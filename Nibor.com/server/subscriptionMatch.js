// Reconoce cuándo un movimiento real (mensaje del banco, gasto manual) es el
// cobro de un gasto fijo, para que el estimado del fijo no se sume encima.
// Regla del usuario: lo que vale al final es el mensaje que confirma el pago.

import { all, estimateSubscriptionCop, getMonthBounds } from './db.js'

// Tolerancia de monto: los cobros reales varían (TRM, IVA, ajustes de factura).
export const AMOUNT_TOLERANCE = 0.35

export function parseKeywords(value) {
  return String(value ?? '')
    .split(',')
    .map((word) => word.trim().toLowerCase())
    .filter(Boolean)
}

/**
 * Elige el fijo que corresponde a un movimiento, o null.
 * Requiere: mismo tipo, alguna palabra clave en la descripción y monto dentro
 * de la tolerancia (si el fijo tiene monto 0 —variable, como agua o gas— basta
 * la palabra). Entre varios candidatos gana el de monto más cercano.
 */
export function matchSubscription(subscriptions, movement) {
  const text = String(movement.descripcion ?? '').toLowerCase()
  const amount = Number(movement.monto ?? 0)
  if (!text || !(amount > 0)) return null

  let best = null
  for (const subscription of subscriptions) {
    if (Number(subscription.activa) !== 1 || subscription.tipo !== movement.tipo) continue
    const keywords = parseKeywords(subscription.palabras_clave)
    if (!keywords.some((word) => text.includes(word))) continue

    const expected = estimateSubscriptionCop(subscription)
    let distance = 0
    if (Number.isFinite(expected) && expected > 0) {
      distance = Math.abs(amount - expected) / expected
      // Ingresos: un pago MAYOR del mismo pagador también es el fijo (p. ej.
      // sueldo + prima juntos en diciembre); uno mucho MENOR no (una prima
      // sola, intereses de cesantías) y queda como ingreso aparte.
      const tooLow = amount < expected * (1 - AMOUNT_TOLERANCE)
      const tooHigh = movement.tipo !== 'ingreso' && amount > expected * (1 + AMOUNT_TOLERANCE)
      if (tooLow || tooHigh) continue
    }
    if (!best || distance < best.distance) best = { subscription, distance }
  }
  return best?.subscription ?? null
}

export async function loadMatchableSubscriptions(db) {
  return all(
    db,
    `SELECT id, nombre, tipo, monto, moneda, monto_original, tasa_cambio, margen_tasa_pct,
            categoria_id, activa, palabras_clave
     FROM subscriptions
     WHERE activa = 1 AND palabras_clave IS NOT NULL AND trim(palabras_clave) <> ''`,
  )
}

/** Sentencias que vinculan un movimiento real a su fijo y borran el estimado del mes. */
export function prepareLinkStatements(db, movementId, subscription, fecha) {
  const { start, end } = getMonthBounds(Number(fecha.slice(0, 4)), Number(fecha.slice(5, 7)))
  return [
    db.prepare(
      `UPDATE movements
       SET subscription_id = ?, categoria_id = COALESCE(?, categoria_id), es_estimado = 0
       WHERE id = ?`,
    ).bind(subscription.id, subscription.categoria_id ?? null, movementId),
    prepareDropEstimatesStatement(db, subscription.id, start, end, movementId),
  ]
}

/** Borra los estimados de un fijo en el rango (el cobro real ya está registrado). */
export function prepareDropEstimatesStatement(db, subscriptionId, start, end, keepId = null) {
  return db.prepare(
    `DELETE FROM movements
     WHERE es_estimado = 1 AND subscription_id = ? AND fecha BETWEEN ? AND ? AND id IS NOT ?`,
  ).bind(subscriptionId, start, end, keepId)
}

/**
 * Antes de aplicar fijos de un mes: vincula los movimientos reales sin fijo
 * que coincidan, para que el NOT EXISTS de "aplicar" los vea y no duplique.
 * Solo vincula si ese fijo aún no tiene un cobro real en el mes.
 */
export async function linkMonthMatches(db, anio, mes) {
  const subscriptions = await loadMatchableSubscriptions(db)
  if (!subscriptions.length) return []

  const { start, end } = getMonthBounds(anio, mes)
  const candidates = await all(
    db,
    `SELECT id, fecha, tipo, descripcion, monto
     FROM movements
     WHERE subscription_id IS NULL AND pago_tarjeta_id IS NULL AND fecha BETWEEN ? AND ?
     ORDER BY fecha, id`,
    start,
    end,
  )
  const realBySubscription = new Set(
    (await all(
      db,
      `SELECT DISTINCT subscription_id FROM movements
       WHERE subscription_id IS NOT NULL AND es_estimado = 0 AND fecha BETWEEN ? AND ?`,
      start,
      end,
    )).map((row) => row.subscription_id),
  )

  const statements = []
  const linked = []
  for (const movement of candidates) {
    const subscription = matchSubscription(subscriptions, movement)
    if (!subscription || realBySubscription.has(subscription.id)) continue
    realBySubscription.add(subscription.id)
    statements.push(...prepareLinkStatements(db, movement.id, subscription, movement.fecha))
    linked.push({ movement_id: movement.id, subscription_id: subscription.id })
  }
  if (statements.length) await db.batch(statements)
  return linked
}

/**
 * Para un movimiento recién creado (p. ej. mensaje del banco): si es el cobro
 * de un fijo, lo vincula y borra el estimado del mes. Devuelve el fijo o null.
 */
export async function linkMovementIfMatches(db, movement) {
  const subscriptions = await loadMatchableSubscriptions(db)
  const subscription = matchSubscription(subscriptions, movement)
  if (!subscription) return null

  const { start, end } = getMonthBounds(Number(movement.fecha.slice(0, 4)), Number(movement.fecha.slice(5, 7)))
  const alreadyPaid = await all(
    db,
    `SELECT id FROM movements
     WHERE subscription_id = ? AND es_estimado = 0 AND fecha BETWEEN ? AND ? AND id <> ?
     LIMIT 1`,
    subscription.id,
    start,
    end,
    movement.id,
  )
  if (alreadyPaid.length) return null

  await db.batch(prepareLinkStatements(db, movement.id, subscription, movement.fecha))
  return subscription
}
