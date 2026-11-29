import { Hono } from 'hono'
import { all, first, isUniqueError, isValidDate, readJson, run, toInteger, toNumber } from '../db.js'
import { guarded, tokenFailure, withDbTimeout } from '../widgetKit.js'
import { linkMovementIfMatches } from '../subscriptionMatch.js'
import { GENERIC_EXPENSE_CATEGORIES, extractMerchant, learnCategoryForMerchant } from '../merchantCategory.js'

const widgetExpenses = new Hono()
const EXTERNAL_SOURCE = 'iphone_shortcut_expense'
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/
const copFormatter = new Intl.NumberFormat('es-CO', {
  style: 'currency',
  currency: 'COP',
  maximumFractionDigits: 0,
})

function isValidExpenseToken(c) {
  const expected = String(c.env.EXPENSES_SHORTCUT_TOKEN ?? '').trim()
  return Boolean(expected) && String(c.req.query('token') ?? '') === expected
}

function bogotaToday() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Bogota',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date())
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]))
  return `${values.year}-${values.month}-${values.day}`
}

function errorResult(status, text, code, extraLog = { auth: 'ok' }) {
  return {
    status,
    payload: { success: false, data: { text }, error: { code } },
    extraLog,
  }
}

async function listExpenseCategories(db) {
  return all(
    db,
    `SELECT id, nombre, icono, color
     FROM categories
     WHERE tipo = 'gasto'
     ORDER BY nombre ASC`,
  )
}

async function resolveExpenseCategory(db, body, tipo = 'gasto') {
  if (body.categoria_id !== undefined && body.categoria_id !== null && body.categoria_id !== '') {
    const id = toInteger(body.categoria_id)
    if (!Number.isInteger(id)) return { error: 'La categoría debe ser válida', status: 400, code: 'BAD_REQUEST' }

    const category = await first(
      db,
      `SELECT id, nombre, icono, color
       FROM categories
       WHERE id = ? AND tipo = ?`,
      id,
      tipo,
    )
    return category
      ? { category }
      : { error: `Categoría de ${tipo} no encontrada`, status: 404, code: 'CATEGORY_NOT_FOUND' }
  }

  const name = String(body.categoria ?? '').trim()
  if (!name) return { error: 'Falta la categoría o categoria_id', status: 400, code: 'BAD_REQUEST' }

  const matches = await all(
    db,
    `SELECT id, nombre, icono, color
     FROM categories
     WHERE tipo = ? AND LOWER(nombre) = LOWER(?)
     ORDER BY id ASC`,
    tipo,
    name,
  )
  if (!matches.length) return { error: `Categoría de ${tipo} no encontrada: ${name}`, status: 404, code: 'CATEGORY_NOT_FOUND' }
  if (matches.length > 1) {
    return {
      error: `Hay varias categorías llamadas ${name}; usa categoria_id`,
      status: 409,
      code: 'AMBIGUOUS_CATEGORY',
    }
  }
  return { category: matches[0] }
}

// Categorías fijas cuando el gasto/ingreso se detectó por mensaje y el Atajo
// no mandó `categoria`/`categoria_id` (o mandó una que no aplica a ese tipo,
// como una categoría de gasto en un mensaje que resultó ser un ingreso). Así
// el Atajo puede quedar en un solo paso — capturar y guardar — sin tener que
// elegir categoría en Shortcuts cada vez; se reclasifica después desde la
// app si hace falta.
const DEFAULT_INCOME_CATEGORY_NAME = 'Otros ingresos'
const DEFAULT_EXPENSE_CATEGORY_NAME = 'Otros gastos'

async function resolveDefaultCategory(db, tipo, name) {
  const matches = await all(
    db,
    `SELECT id, nombre, icono, color
     FROM categories
     WHERE tipo = ? AND LOWER(nombre) = LOWER(?)
     ORDER BY id ASC`,
    tipo,
    name,
  )
  if (!matches.length) {
    return {
      error: `Categoría de ${tipo} por defecto no encontrada: "${name}". Créala en Configuración.`,
      status: 404,
      code: 'CATEGORY_NOT_FOUND',
    }
  }
  if (matches.length > 1) {
    return {
      error: `Hay varias categorías llamadas "${name}"; deja solo una en Configuración`,
      status: 409,
      code: 'AMBIGUOUS_CATEGORY',
    }
  }
  return { category: matches[0] }
}

function resolveDefaultIncomeCategory(db) {
  return resolveDefaultCategory(db, 'ingreso', DEFAULT_INCOME_CATEGORY_NAME)
}

function resolveDefaultExpenseCategory(db) {
  return resolveDefaultCategory(db, 'gasto', DEFAULT_EXPENSE_CATEGORY_NAME)
}

// Bancolombia manda un mensaje DISTINTO cuando una compra es rechazada
// ("tu compra... no fue exitosa, el cupo... no se afectó") — sin ninguno de
// los OUTGOING_MONEY_VERBS de abajo, así que ya no matchea el patrón de
// monto por sí solo. Se detecta aparte para responder claro en vez de un
// 400 genérico, y sobre todo para que quede explícito que NUNCA se crea un
// movimiento para una compra rechazada, sin importar qué diga el mensaje.
const DECLINED_PURCHASE_PATTERN = /no fue exitosa|no se afect[oó]|transacci[oó]n rechazada|compra rechazada/i

// Notificaciones de dinero que SALE de la cuenta ("gasto") o que ENTRA
// ("ingreso"). Cubre tanto Bancolombia ("Compraste COP654.139,00...",
// "Transferiste $7,700.00...") como Nu ("Compra aprobada por $81.985,00",
// "Recibiste 100,00 en tu cuenta"), sin necesitar saber cuál banco mandó el
// mensaje — ambos "siempre dicen de dónde viene la plata", solo que con
// palabras y formato de monto distintos. Agregar un banco nuevo es agregar
// su frase a la lista correspondiente; nunca mezclar un verbo entrante en la
// lista de salientes ni viceversa, porque de eso depende si se crea un gasto
// o un ingreso. Para la descripción se usa el mensaje completo (no solo el
// destinatario) porque el formato varía entre plantillas y el texto completo
// nunca deja afuera información útil; solo se recorta el relleno de "¿Dudas?
// Llamanos..." al final (si existe), quedándose con todo hasta la hora.
const OUTGOING_MONEY_VERBS = ['transferiste', 'pagaste', 'retiraste', 'compraste', 'compra\\s+aprobada']
const INCOMING_MONEY_VERBS = ['recibiste']
// El monto puede venir con "$" (Bancolombia: "$2,500.00", coma miles/punto
// decimal; Nu: "$81.985,00", punto miles/coma decimal), con "COP" (Bancolombia
// "COP654.139,00") o sin ningún signo (Nu: "Recibiste 100,00 en tu cuenta").
// No se puede asumir el separador de miles/decimal por el signo porque
// Bancolombia y Nu lo usan al revés uno del otro — se interpreta el número
// completo con parseColombianAmount() en vez de fijarlo aquí.
const AMOUNT_TOKEN = '(?:\\$|COP)?\\s*([\\d]{1,3}(?:[.,]\\d{3})*(?:[.,]\\d{1,2})?)'
const OUTGOING_AMOUNT_PATTERN = new RegExp(`\\b(?:${OUTGOING_MONEY_VERBS.join('|')})\\b.*?${AMOUNT_TOKEN}`, 'is')
const INCOMING_AMOUNT_PATTERN = new RegExp(`\\b(?:${INCOMING_MONEY_VERBS.join('|')})\\b.*?${AMOUNT_TOKEN}`, 'is')
const TRANSFER_TIMESTAMP_CUTOFF = /^(.*?a las\s+\d{1,2}:\d{2}\.?)/is

// Los últimos 4 dígitos de "tu" tarjeta/cuenta (nunca la de destino de una
// transferencia) para matchear contra Tarjetas y saber con qué se pagó.
// Cubre "con tu T.Cred *9317", "con tu T.Deb *1234", "desde tu cuenta 5702"
// / "desde tu cuenta *5702" (Bancolombia, con o sin asterisco) y "con tu
// tarjeta 1364" (Nu, sin asterisco ni abreviatura). No matchea "a la cuenta
// *3104772928" (cuenta destino de otra persona) porque esa no lleva "tu"
// antes. Los mensajes de Nu por llave/QR recibidos no traen ningún dígito
// de la cuenta propia — en ese caso simplemente no hay tarjeta que vincular.
const CARD_DIGITS_PATTERN = /(?:tu\s+cuenta|tu\s+tarjeta|T\.?\s?Cred(?:ito)?|T\.?\s?Deb(?:ito)?)\s*\*?\s*(\d{4})\b/i

function extractCardDigitsFromMensaje(mensaje) {
  const match = mensaje.match(CARD_DIGITS_PATTERN)
  return match ? match[1] : null
}

// Interpreta un monto colombiano sin asumir de antemano cuál signo (",", ".")
// es el separador decimal: el que aparece último y tiene 1-2 dígitos después
// es el decimal; el otro (si aparece) es el separador de miles. Cubre
// "654.139,00" (Bancolombia COP), "2,500.00" (Bancolombia $), "81.985,00"
// (Nu $) y "100,00" (Nu sin signo) con la misma lógica.
// Si tras el último signo vienen exactamente 3 dígitos, no es decimal sino
// miles ("$196,672" = 196.672 pesos, "$30,000" = 30.000): Bancolombia a veces
// manda el monto sin los ",00".
export function parseColombianAmount(raw) {
  if (!raw) return null
  const str = raw.trim()
  const lastComma = str.lastIndexOf(',')
  const lastDot = str.lastIndexOf('.')
  const lastSeparator = Math.max(lastComma, lastDot)
  let normalized
  if (lastSeparator === -1) {
    normalized = str
  } else if (str.length - lastSeparator - 1 === 3) {
    normalized = str.replace(/[.,]/g, '')
  } else if (lastComma > lastDot) {
    normalized = str.replace(/\./g, '').replace(',', '.')
  } else {
    normalized = str.replace(/,/g, '')
  }
  const value = Number(normalized)
  return Number.isFinite(value) ? value : null
}

function parseAmountMatch(match) {
  if (!match) return null
  return parseColombianAmount(match[1])
}

// Detecta si el mensaje describe dinero saliente o entrante y extrae el
// monto en el mismo paso; null si no coincide con ningún verbo conocido.
function detectMovementFromMensaje(mensaje) {
  const outgoing = mensaje.match(OUTGOING_AMOUNT_PATTERN)
  if (outgoing) return { tipo: 'gasto', monto: parseAmountMatch(outgoing) }
  const incoming = mensaje.match(INCOMING_AMOUNT_PATTERN)
  if (incoming) return { tipo: 'ingreso', monto: parseAmountMatch(incoming) }
  return null
}

function descripcionFromMensaje(mensaje) {
  const cutoffMatch = mensaje.match(TRANSFER_TIMESTAMP_CUTOFF)
  const cleaned = (cutoffMatch ? cutoffMatch[1] : mensaje).replace(/\s+/g, ' ').trim()
  return cleaned.length > 200 ? cleaned.slice(0, 200) : cleaned
}

function describeReceived(value, max = 120) {
  const str = String(value ?? '')
  if (!str) return '(vacío)'
  return str.length > max ? `"${str.slice(0, max)}…"` : `"${str}"`
}

// Cuando el Atajo manda `mensaje` sin `request_id` (generar un UUID desde
// Atajos es incómodo), se deriva uno solo del texto del mensaje. El mensaje
// de Bancolombia trae la hora exacta al minuto, así que dos pagos reales del
// mismo monto el mismo día no chocan entre sí; el mismo mensaje repetido
// (reintento del Atajo) sí da el mismo hash y queda deduplicado.
async function hashMensaje(mensaje) {
  const bytes = new TextEncoder().encode(mensaje)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 40)
}

async function normalizeExpense(body, c) {
  const mensaje = String(body.mensaje ?? '').trim()

  let tipo = body.tipo === 'ingreso' ? 'ingreso' : 'gasto'
  let monto = null
  const montoFromBody = toNumber(body.monto)
  if (Number.isFinite(montoFromBody) && montoFromBody > 0) {
    monto = montoFromBody
  } else if (mensaje) {
    const detected = detectMovementFromMensaje(mensaje)
    if (detected) {
      tipo = detected.tipo
      monto = detected.monto
    }
  }

  let descripcion = String(body.descripcion ?? '').trim()
  if (!descripcion && mensaje) {
    descripcion = descripcionFromMensaje(mensaje)
  }

  const cardDigits = mensaje ? extractCardDigitsFromMensaje(mensaje) : null

  const fecha = String(body.fecha ?? '').trim() || bogotaToday()
  let request_id = String(
    body.request_id
      ?? body.idempotency_key
      ?? c.req.header('idempotency-key')
      ?? '',
  ).trim()

  if (!request_id && mensaje) {
    request_id = await hashMensaje(mensaje)
  }

  if (!Number.isFinite(monto) || monto <= 0) {
    const outgoingDisplay = OUTGOING_MONEY_VERBS.map((v) => v.replace(/\\s\+/g, ' ')).join(', ')
    const incomingDisplay = INCOMING_MONEY_VERBS.map((v) => v.replace(/\\s\+/g, ' ')).join(', ')
    return {
      error: mensaje
        ? `No se pudo detectar el monto en el mensaje (se esperaba una frase de dinero saliente — ${outgoingDisplay} — o entrante — ${incomingDisplay} — seguida de un monto, con o sin "$"/"COP"). Mensaje recibido: ${describeReceived(mensaje, 300)}`
        : `El monto debe ser mayor a 0. Valor de "monto" recibido: ${describeReceived(body.monto)}`,
      status: 400,
      code: 'BAD_REQUEST',
    }
  }
  if (!descripcion) {
    return {
      error: `La descripción es obligatoria. Campos recibidos: descripcion=${describeReceived(body.descripcion)}, mensaje=${describeReceived(body.mensaje)}`,
      status: 400,
      code: 'BAD_REQUEST',
    }
  }
  if (descripcion.length > 200) {
    return {
      error: `La descripción no puede superar 200 caracteres (tiene ${descripcion.length}). Recibida: ${describeReceived(descripcion, 60)}`,
      status: 400,
      code: 'BAD_REQUEST',
    }
  }
  if (!isValidDate(fecha)) {
    return {
      error: `La fecha debe existir y tener formato YYYY-MM-DD. Valor recibido: ${describeReceived(fecha)}`,
      status: 400,
      code: 'BAD_REQUEST',
    }
  }
  if (!REQUEST_ID_PATTERN.test(request_id)) {
    return {
      error: `request_id debe ser un UUID o identificador de 8 a 128 caracteres (a-z, A-Z, 0-9, ".", "_", ":", "-"). Valor recibido: ${describeReceived(request_id)} (longitud: ${request_id.length})`,
      status: 400,
      code: 'BAD_REQUEST',
    }
  }

  return { expense: { tipo, monto, descripcion, fecha, request_id, cardDigits } }
}

async function getExpenseByRequestId(db, requestId) {
  return first(
    db,
    `SELECT
       m.id, m.fecha, m.tipo, m.categoria_id, m.descripcion, m.monto, m.card_id,
       m.external_id AS request_id,
       c.nombre AS categoria, c.icono AS categoria_icono,
       t.nombre AS card_nombre, t.entidad AS card_entidad, t.ultimos_digitos AS card_ultimos_digitos, t.tipo AS card_tipo
     FROM movements m
     LEFT JOIN categories c ON c.id = m.categoria_id
     LEFT JOIN cards t ON t.id = m.card_id
     WHERE m.external_source = ? AND m.external_id = ?`,
    EXTERNAL_SOURCE,
    requestId,
  )
}

async function getExpenseById(db, id) {
  return first(
    db,
    `SELECT
       m.id, m.fecha, m.tipo, m.categoria_id, m.descripcion, m.monto, m.card_id,
       m.external_id AS request_id,
       c.nombre AS categoria, c.icono AS categoria_icono,
       t.nombre AS card_nombre, t.entidad AS card_entidad, t.ultimos_digitos AS card_ultimos_digitos, t.tipo AS card_tipo
     FROM movements m
     LEFT JOIN categories c ON c.id = m.categoria_id
     LEFT JOIN cards t ON t.id = m.card_id
     WHERE m.id = ?`,
    id,
  )
}

// Solo una tarjeta/cuenta activa con esos últimos 4 dígitos: si hay 0 o más
// de una (coincidencia entre dos tarjetas), no se adivina — el gasto se
// registra igual, simplemente sin tarjeta vinculada.
async function resolveCardFromDigits(db, digits) {
  if (!digits) return null
  const matches = await all(
    db,
    `SELECT id, nombre, entidad, ultimos_digitos, tipo FROM cards WHERE activa = 1 AND ultimos_digitos = ?`,
    digits,
  )
  return matches.length === 1 ? matches[0] : null
}

function matchesExisting(existing, expense, categoryId) {
  return existing.tipo === expense.tipo
    && existing.fecha === expense.fecha
    && existing.categoria_id === categoryId
    && existing.descripcion === expense.descripcion
    && Math.abs(Number(existing.monto) - expense.monto) < 0.000001
}

function cardLabel(movement) {
  if (!movement.card_nombre) return ''
  const icon = movement.card_tipo === 'cuenta' ? '🏦' : '💳'
  const digits = movement.card_ultimos_digitos ? ` *${movement.card_ultimos_digitos}` : ''
  return ` · ${icon} ${movement.card_nombre}${digits}`
}

function successResult(movement, duplicate, dbMs) {
  const icon = movement.categoria_icono ? `${movement.categoria_icono} ` : ''
  const duplicateText = duplicate ? ' (ya estaba registrado)' : ''
  const label = movement.tipo === 'ingreso' ? 'Ingreso' : 'Gasto'
  return {
    status: duplicate ? 200 : 201,
    payload: {
      success: true,
      data: {
        text: `✅ ${label} registrado${duplicateText}: ${copFormatter.format(Number(movement.monto))} · ${movement.descripcion} · ${icon}${movement.categoria}${cardLabel(movement)}`,
        duplicado: duplicate,
        movimiento: movement,
      },
    },
    extraLog: { auth: 'ok', dbMs, duplicate, movementId: movement.id },
  }
}

// GET sirve el catálogo para "Elegir de la lista" en Atajos. No devuelve
// movimientos ni totales financieros.
widgetExpenses.get('/', (c) => guarded(c, '/api/widget/expenses', async () => {
  if (!isValidExpenseToken(c)) return tokenFailure()

  const dbStart = Date.now()
  const categories = await withDbTimeout(listExpenseCategories(c.env.DB), 'listarCategoriasGasto')
  const dbMs = Date.now() - dbStart
  return {
    status: 200,
    payload: {
      success: true,
      data: {
        text: `${categories.length} categorías de gasto disponibles`,
        categorias: categories,
        categorias_nombres: categories.map((category) => category.nombre),
      },
    },
    extraLog: { auth: 'ok', dbMs, categoryCount: categories.length },
  }
}))

// POST registra un gasto o un ingreso (según el mensaje detectado, o
// tipo:'ingreso' explícito). request_id es opcional cuando se manda mensaje
// (se deriva por hash); si se manda, es obligatorio que sea único para que
// un reintento del Atajo responda con el movimiento existente sin insertar
// un duplicado.
widgetExpenses.post('/', (c) => guarded(c, '/api/widget/expenses', async () => {
  if (!isValidExpenseToken(c)) return tokenFailure()

  const body = await readJson(c)
  if (!body) return errorResult(400, 'Body JSON inválido', 'BAD_REQUEST')

  const mensaje = String(body.mensaje ?? '')
  if (mensaje && DECLINED_PURCHASE_PATTERN.test(mensaje)) {
    return {
      status: 200,
      payload: {
        success: true,
        data: {
          text: '🚫 Compra rechazada: no se registró ningún gasto (el cupo no se afectó).',
          duplicado: false,
          movimiento: null,
        },
      },
      extraLog: { auth: 'ok', declinedPurchase: true },
    }
  }

  const normalized = await normalizeExpense(body, c)
  if (normalized.error) return errorResult(normalized.status, normalized.error, normalized.code)

  const dbStart = Date.now()
  const categoriaProvided = (body.categoria_id !== undefined && body.categoria_id !== null && body.categoria_id !== '')
    || (typeof body.categoria === 'string' && body.categoria.trim() !== '')

  // Un ingreso detectado por mensaje ("recibiste...") usa siempre la
  // categoría por defecto, ignorando `categoria`/`categoria_id` del body
  // (ver comentario en resolveDefaultCategory): el Atajo manda un valor
  // pensado para gastos que no existe como categoría de ingreso. Un gasto
  // detectado por mensaje SIN categoría explícita también usa un default
  // ("Otros gastos") para no exigirle al Atajo un paso extra de elegir
  // categoría; si sí manda una, se respeta. El flujo manual (sin mensaje,
  // con tipo explícito) siempre respeta lo que venga en el body.
  let categoryResult
  if (normalized.expense.tipo === 'ingreso' && mensaje) {
    categoryResult = await withDbTimeout(resolveDefaultIncomeCategory(c.env.DB), 'buscarCategoriaIngresoDefecto')
  } else if (normalized.expense.tipo === 'gasto' && mensaje && !categoriaProvided) {
    categoryResult = await withDbTimeout(resolveDefaultExpenseCategory(c.env.DB), 'buscarCategoriaGastoDefecto')
  } else {
    categoryResult = await withDbTimeout(
      resolveExpenseCategory(c.env.DB, body, normalized.expense.tipo),
      'buscarCategoriaAtajo',
    )
  }
  if (categoryResult.error) {
    return errorResult(categoryResult.status, categoryResult.error, categoryResult.code, {
      auth: 'ok',
      dbMs: Date.now() - dbStart,
    })
  }

  const expense = normalized.expense
  let category = categoryResult.category

  // Compra por mensaje con categoría genérica (o sin categoría): si ya
  // clasificaste antes ese comercio, se usa esa categoría. Una categoría
  // específica mandada por el Atajo se respeta.
  if (expense.tipo === 'gasto' && mensaje
    && (!categoriaProvided || GENERIC_EXPENSE_CATEGORIES.includes(String(category.nombre).toLowerCase()))) {
    try {
      const learned = await withDbTimeout(
        learnCategoryForMerchant(c.env.DB, extractMerchant(mensaje)),
        'aprenderCategoriaComercio',
      )
      if (learned) category = learned
    } catch (error) {
      console.error('aprender categoria comercio:', error)
    }
  }

  // Tarjeta/cuenta: si el body manda card_id explícito se respeta (aunque no
  // exista, simplemente no queda ninguna vinculada); si no, se intenta
  // detectar por los últimos 4 dígitos del mensaje.
  let card = null
  if (body.card_id !== undefined && body.card_id !== null && body.card_id !== '') {
    const cardId = toInteger(body.card_id)
    if (Number.isInteger(cardId)) {
      card = await withDbTimeout(
        first(c.env.DB, 'SELECT id, nombre, entidad, ultimos_digitos, tipo FROM cards WHERE id = ?', cardId),
        'buscarTarjetaExplicita',
      )
    }
  } else if (expense.cardDigits) {
    card = await withDbTimeout(resolveCardFromDigits(c.env.DB, expense.cardDigits), 'buscarTarjetaPorDigitos')
  }
  const cardId = card?.id ?? null

  let existing = await withDbTimeout(
    getExpenseByRequestId(c.env.DB, expense.request_id),
    'buscarGastoIdempotente',
  )
  if (existing) {
    if (!matchesExisting(existing, expense, category.id)) {
      return errorResult(
        409,
        'request_id ya fue usado por otro gasto; genera un UUID nuevo',
        'IDEMPOTENCY_CONFLICT',
        { auth: 'ok', dbMs: Date.now() - dbStart, duplicate: true, conflict: true },
      )
    }
    return successResult(existing, true, Date.now() - dbStart)
  }

  let meta
  try {
    meta = await withDbTimeout(
      run(
        c.env.DB,
        `INSERT INTO movements (
           fecha, tipo, categoria_id, descripcion, monto, subscription_id, card_id,
           external_source, external_id
         )
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
        expense.fecha,
        expense.tipo,
        category.id,
        expense.descripcion,
        expense.monto,
        cardId,
        EXTERNAL_SOURCE,
        expense.request_id,
      ),
      'crearGastoAtajo',
    )
  } catch (error) {
    if (!isUniqueError(error)) throw error
    existing = await withDbTimeout(
      getExpenseByRequestId(c.env.DB, expense.request_id),
      'recuperarGastoIdempotente',
    )
    if (!existing || !matchesExisting(existing, expense, category.id)) {
      return errorResult(
        409,
        'request_id ya fue usado por otro gasto; genera un UUID nuevo',
        'IDEMPOTENCY_CONFLICT',
        { auth: 'ok', dbMs: Date.now() - dbStart, duplicate: true, conflict: true },
      )
    }
    return successResult(existing, true, Date.now() - dbStart)
  }

  // Si el mensaje es el cobro de un gasto fijo, se vincula y reemplaza al
  // estimado del mes (manda el mensaje). Un fallo aquí no tumba el atajo.
  try {
    await withDbTimeout(
      linkMovementIfMatches(c.env.DB, {
        id: meta.last_row_id,
        fecha: expense.fecha,
        tipo: expense.tipo,
        descripcion: expense.descripcion,
        monto: expense.monto,
      }),
      'vincularGastoFijo',
    )
  } catch (error) {
    console.error('vincular gasto fijo:', error)
  }

  const movement = await withDbTimeout(getExpenseById(c.env.DB, meta.last_row_id), 'leerGastoAtajo')
  return successResult(movement, false, Date.now() - dbStart)
}))

export default widgetExpenses
