import assert from 'node:assert/strict'
import test from 'node:test'

import { parseColombianAmount } from '../server/routes/widgetExpenses.js'

test('parseColombianAmount entiende los formatos de Bancolombia y Nu', () => {
  assert.equal(parseColombianAmount('654.139,00'), 654139)
  assert.equal(parseColombianAmount('2,500.00'), 2500)
  assert.equal(parseColombianAmount('81.985,00'), 81985)
  assert.equal(parseColombianAmount('100,00'), 100)
  assert.equal(parseColombianAmount('65.940,67'), 65940.67)
  assert.equal(parseColombianAmount('1,460,391.54'), 1460391.54)
})

test('parseColombianAmount: 3 dígitos tras el último signo son miles, no decimales', () => {
  assert.equal(parseColombianAmount('196,672'), 196672)
  assert.equal(parseColombianAmount('30,000'), 30000)
  assert.equal(parseColombianAmount('1.500'), 1500)
  assert.equal(parseColombianAmount('7,374,063'), 7374063)
})
