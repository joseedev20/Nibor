// Aprende la categoría de un comercio desde el historial: si ya clasificaste
// una compra de "Calypso" como Mercado, la siguiente que llegue por mensaje
// del banco queda en Mercado sin tener que corregirla a mano.

import { all } from './db.js'

// Categorías "de relleno": las que pone el Atajo o el default cuando no sabe.
// No se aprenden de ellas y sí se pueden reemplazar por una aprendida.
export const GENERIC_EXPENSE_CATEGORIES = ['otros gastos', 'transferencias']

const MIN_MERCHANT_LENGTH = 4

/**
 * Extrae el comercio de un mensaje de compra:
 *  - Bancolombia: "Compraste COP65.940,67 en ANTHROPIC* CLAUDE SU, el 24/10..."
 *  - Nu:          "Compra aprobada por $11.100,00 En JHONFARMA DROGUERIAS por $11.100..."
 * Transferencias y pagos a llaves no tienen comercio y devuelven null.
 */
export function extractMerchant(message) {
  const text = String(message ?? '').replace(/\s+/g, ' ').trim()
  if (!/compr(a|aste)/i.test(text)) return null

  const match = text.match(/\ben (.+?)(?:,| con tu\b| por \$| por COP| el \d)/i)
  if (!match) return null

  const merchant = match[1].trim().toLowerCase()
  return merchant.length >= MIN_MERCHANT_LENGTH ? merchant : null
}

/** Categoría del gasto más reciente en el mismo comercio, si no es genérica. */
export async function learnCategoryForMerchant(db, merchant) {
  if (!merchant) return null
  const rows = await all(
    db,
    `SELECT c.id, c.nombre, c.icono, c.color
     FROM movements m
     JOIN categories c ON c.id = m.categoria_id
     WHERE m.tipo = 'gasto' AND c.tipo = 'gasto' AND instr(LOWER(m.descripcion), ?) > 0
     ORDER BY m.fecha DESC, m.id DESC
     LIMIT 10`,
    merchant,
  )
  return rows.find((row) => !GENERIC_EXPENSE_CATEGORIES.includes(row.nombre.toLowerCase())) ?? null
}
