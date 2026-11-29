import assert from 'node:assert/strict'
import test from 'node:test'

import { extractMerchant } from '../server/merchantCategory.js'
import { matchSubscription, parseKeywords } from '../server/subscriptionMatch.js'

const cop = (id, nombre, tipo, monto, palabras_clave) => ({
  id, nombre, tipo, monto, moneda: 'COP', monto_original: monto, activa: 1, palabras_clave,
})

const salario = cop(1, 'Salario', 'ingreso', 7_000_000, 'PAGADOR SAS')
const youtube = cop(2, 'Youtube', 'gasto', 47_900, 'YOUTUBE')
const googleOne = cop(3, 'Google One', 'gasto', 19_900, 'GOOGLE')
const luz = cop(4, 'Luz', 'gasto', 75_000, 'ENEL')
const agua = cop(5, 'Agua', 'gasto', 0, 'ACUEDUCTO')
const subs = [salario, youtube, googleOne, luz, agua]

const msg = (tipo, monto, descripcion) => ({ tipo, monto, descripcion })

test('parseKeywords separa por coma, recorta y pasa a minúsculas', () => {
  assert.deepEqual(parseKeywords(' COMCEL, Claro ,, '), ['comcel', 'claro'])
  assert.deepEqual(parseKeywords(null), [])
})

test('el sueldo se reconoce por el pagador y un monto cercano', () => {
  assert.equal(matchSubscription(subs, msg('ingreso', 7_374_063, 'Recibiste un pago de PAGADOR SAS'))?.id, 1)
})

test('una prima sola (monto menor) no se toma como el sueldo', () => {
  assert.equal(matchSubscription(subs, msg('ingreso', 3_500_000, 'Recibiste un pago de PAGADOR SAS')), null)
})

test('sueldo + prima en un solo pago sí cuenta como el sueldo (ingreso mayor)', () => {
  assert.equal(matchSubscription(subs, msg('ingreso', 10_500_000, 'Recibiste un pago de PAGADOR SAS'))?.id, 1)
})

test('un gasto mucho mayor al fijo no se vincula', () => {
  assert.equal(matchSubscription(subs, msg('gasto', 300_000, 'Transferiste a ENEL COLOMBIA')), null)
})

test('mismo comercio para dos fijos: gana el de monto más cercano', () => {
  assert.equal(matchSubscription(subs, msg('gasto', 47_900, 'GOOGLE *PLAY YOUTUBE'))?.id, 2)
  assert.equal(matchSubscription(subs, msg('gasto', 19_900, 'GOOGLE *PLAY YOUTUBE'))?.id, 3)
})

test('el tipo debe coincidir y sin palabra clave no hay vínculo', () => {
  assert.equal(matchSubscription(subs, msg('gasto', 7_000_000, 'PAGADOR SAS')), null)
  assert.equal(matchSubscription(subs, msg('ingreso', 7_000_000, 'Recibiste un pago de OTRA EMPRESA')), null)
})

test('fijo de monto variable (0) se reconoce solo por la palabra', () => {
  assert.equal(matchSubscription(subs, msg('gasto', 63_000, 'Pagaste a ACUEDUCTO'))?.id, 5)
})

test('extractMerchant saca el comercio de mensajes de Bancolombia y Nu', () => {
  assert.equal(extractMerchant('Bancolombia: Compraste COP222.395,00 en CALYPSO DEL CARIBE CHI con tu T.Cred *9317, el 16/11/2026'), 'calypso del caribe chi')
  assert.equal(extractMerchant('Bancolombia: Compraste COP65.940,67 en ANTHROPIC* CLAUDE SU, el 24/09/2026 a las 21:06.'), 'anthropic* claude su')
  assert.equal(extractMerchant('Compra aprobada por $11.100,00 En JHONFARMA DROGUERIAS por $11.100,00 con tu tarjeta Nu'), 'jhonfarma droguerias')
})

test('extractMerchant ignora transferencias y pagos a llaves', () => {
  assert.equal(extractMerchant('Bancolombia: JOSE, transferiste $87,000.00 a la llave juanca desde tu cuenta'), null)
  assert.equal(extractMerchant('Bancolombia: Recibiste un pago por $7,374,063.00 de EMPRESA'), null)
})
