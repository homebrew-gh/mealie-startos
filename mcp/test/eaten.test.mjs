import test from 'node:test'
import assert from 'node:assert/strict'
import { parseEatenMessage, summarizeEaten } from '../dist/eaten.js'

test('parseEatenMessage reads what YesChef writes and ignores anything else', () => {
  assert.deepEqual(parseEatenMessage('1.5 servings for dinner on 2026-12-27'), {
    servings: 1.5,
    meal: 'dinner',
    date: '2026-12-27',
  })
  assert.equal(parseEatenMessage('1 serving for lunch on 2026-12-27')?.servings, 1)
  assert.equal(parseEatenMessage('0 servings for lunch on 2026-12-27'), undefined)
  assert.equal(parseEatenMessage('Loved it'), undefined)
  assert.equal(parseEatenMessage(null), undefined)
})

test('summarizeEaten scales by servings, totals each day and orders meals', () => {
  const chili = { slug: 'chili', name: 'Chili' }
  const rice = { slug: 'rice', name: 'Rice' }
  const [first, second] = summarizeEaten([
    { date: '2026-12-27', meal: 'dinner', recipe: chili, servings: 1, perServing: { calories: 400, protein: 30 } },
    { date: '2026-12-26', meal: 'dinner', recipe: rice, servings: 0.5, perServing: { calories: 201 } },
    { date: '2026-12-26', meal: 'lunch', recipe: chili, servings: 1.5, perServing: { calories: 400, protein: 30 } },
  ])
  assert.equal(first.date, '2026-12-26')
  assert.deepEqual(first.eaten.map((e) => e.meal), ['lunch', 'dinner'])
  assert.deepEqual(first.eaten[0].nutrition, { calories: 600, protein: 45 })
  assert.deepEqual(first.totals, { calories: 700.5, protein: 45 })
  assert.deepEqual(first.incomplete.protein, ['Rice'])
  assert.equal(first.incomplete.calories, undefined)
  assert.equal(second.totals.calories, 400)
})

test('summarizeEaten keeps people apart and flags dishes without nutrition', () => {
  const days = summarizeEaten([
    { date: '2026-12-27', meal: 'dinner', person: 'A', recipe: { name: 'Soup' }, servings: 1 },
    { date: '2026-12-27', meal: 'dinner', person: 'B', recipe: { name: 'Soup' }, servings: 2, perServing: { calories: 100 } },
  ])
  assert.equal(days.length, 2)
  assert.deepEqual(days[0].totals, {})
  assert.deepEqual(days[0].incomplete.calories, ['Soup'])
  assert.deepEqual(days[1].totals, { calories: 200 })
})
