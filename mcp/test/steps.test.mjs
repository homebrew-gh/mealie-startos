import test from 'node:test'
import assert from 'node:assert/strict'
import * as z from 'zod/v4'
import {
  RECIPE_UPDATE_SUBJECT,
  buildMealieInstructions,
  ensureIngredientReferenceIds,
  findOutOfRangeIngredientIndexes,
  flattenIngredients,
  formatInstructions,
  groupCookNotes,
  instructionEntry,
  mergeUpdatedIngredients,
  parseServingsNumber,
  propagateSplitStepReferences,
  pruneOrphanedStepReferences,
  recipeGaps,
  unlabeledFoodsForRecipe,
} from '../dist/steps.js'

test('instructionEntry emits a direct object JSON schema without anyOf flattening', () => {
  const schema = z.toJSONSchema(z.array(instructionEntry))
  assert.equal(schema.type, 'array')
  assert.equal(schema.items.type, 'object')
  assert.equal(schema.items.anyOf, undefined)
  assert.deepEqual(Object.keys(schema.items.properties).sort(), [
    'ingredients',
    'summary',
    'text',
    'title',
  ])
  assert.deepEqual(schema.items.required, ['text'])
})

test('mergeUpdatedIngredients preserves referenceId and parsed fields for unchanged lines', () => {
  const existing = [
    {
      referenceId: 'ref-1',
      quantity: 2,
      unit: { id: 'u1', name: 'cup' },
      food: { id: 'f1', name: 'flour' },
      display: '2 cups flour',
      originalText: '2 cups of flour',
      note: '',
      title: '',
    },
    {
      referenceId: 'ref-2',
      quantity: 1,
      food: { id: 'f2', name: 'salt' },
      display: '1 tsp salt',
      originalText: '1 tsp salt',
      note: '',
      title: '',
    },
  ]
  let seq = 0
  const next = mergeUpdatedIngredients(
    existing,
    ['2 cups flour', '2 tbsp olive oil', '1 tsp salt'],
    ['Dry', undefined, undefined],
    () => `new-${++seq}`,
  )
  assert.equal(next.length, 3)
  // Matched by display, kept referenceId & food, updated section heading
  assert.equal(next[0].referenceId, 'ref-1')
  assert.equal(next[0].food.id, 'f1')
  assert.equal(next[0].title, 'Dry')
  // New line gets fresh referenceId and stays unlinked for parser
  assert.equal(next[1].referenceId, 'new-1')
  assert.equal(next[1].food, undefined)
  assert.equal(next[1].originalText, '2 tbsp olive oil')
  // Reordered unchanged line keeps its original referenceId
  assert.equal(next[2].referenceId, 'ref-2')
  assert.equal(next[2].food.id, 'f2')
})

test('buildMealieInstructions resolves 0-based ingredient indexes and round-trips via formatInstructions', () => {
  const ings = ensureIngredientReferenceIds(
    [{ originalText: '1 lb steak', referenceId: 'r-steak' }, { originalText: '2 tbsp butter' }],
    () => 'r-butter',
  )
  let seq = 0
  const { instructions, invalidIndexes } = buildMealieInstructions(
    [
      'Preheat skillet.',
      {
        title: 'Cook',
        summary: 'Sear the steak',
        text: 'Sear steak in butter for 4 minutes per side.',
        ingredients: [0, 1, 1, 99],
      },
    ],
    ings,
    [{ id: 'step-existing-0' }],
    () => `step-${++seq}`,
  )
  assert.deepEqual(invalidIndexes, [99])
  assert.equal(instructions[0].id, 'step-existing-0')
  assert.deepEqual(instructions[0].ingredientReferences, [])
  assert.equal(instructions[1].title, 'Cook')
  assert.equal(instructions[1].summary, 'Sear the steak')
  assert.deepEqual(instructions[1].ingredientReferences, [
    { referenceId: 'r-steak' },
    { referenceId: 'r-butter' },
  ])

  const formatted = formatInstructions(instructions, ings)
  assert.deepEqual(formatted, [
    {
      index: 0,
      title: undefined,
      summary: undefined,
      text: 'Preheat skillet.',
      ingredients: undefined,
    },
    {
      index: 1,
      title: 'Cook',
      summary: 'Sear the steak',
      text: 'Sear steak in butter for 4 minutes per side.',
      ingredients: [0, 1],
    },
  ])
})

test('pruneOrphanedStepReferences removes deleted ingredient references', () => {
  const steps = [
    {
      id: 's1',
      text: 'Mix.',
      ingredientReferences: [{ referenceId: 'r1' }, { referenceId: 'r-deleted' }],
    },
  ]
  const pruned = pruneOrphanedStepReferences(steps, [{ referenceId: 'r1' }])
  assert.ok(pruned)
  assert.deepEqual(pruned[0].ingredientReferences, [{ referenceId: 'r1' }])
  assert.equal(pruneOrphanedStepReferences(pruned, [{ referenceId: 'r1' }]), undefined)
})

test('propagateSplitStepReferences expands references when combined lines split', () => {
  const steps = [
    {
      id: 's1',
      text: 'Season with salt and pepper.',
      ingredientReferences: [{ referenceId: 'r-sp' }],
    },
    { id: 's2', text: 'Rest 5 minutes.', ingredientReferences: [] },
  ]
  const updated = propagateSplitStepReferences(
    steps,
    new Map([['r-sp', ['r-pepper']]]),
  )
  assert.ok(updated)
  assert.deepEqual(updated[0].ingredientReferences, [
    { referenceId: 'r-sp' },
    { referenceId: 'r-pepper' },
  ])
  assert.deepEqual(updated[1].ingredientReferences, [])
})

test('parseServingsNumber extracts leading numeric serving count', () => {
  assert.equal(parseServingsNumber('4 servings'), 4)
  assert.equal(parseServingsNumber('Makes 6 portions'), 6)
  assert.equal(parseServingsNumber('2.5'), 2.5)
  assert.equal(parseServingsNumber('a bunch'), undefined)
  assert.equal(parseServingsNumber(undefined), undefined)
})

test('unlabeledFoodsForRecipe and recipeGaps report actionable missing metadata', () => {
  const labels = [{ id: 'l1', name: 'Produce' }]
  const recipe = {
    recipeCategory: [],
    prepTime: '15 minutes',
    performTime: '',
    image: '',
    recipeIngredient: [
      { originalText: '1 onion', food: { id: 'f1', name: 'onion', labelId: 'l1' } },
      { originalText: '1 tsp cumin', food: { id: 'f2', name: 'cumin' } },
      { originalText: '1/2 tsp cumin', food: { id: 'f2', name: 'cumin' } },
      { originalText: 'splash of water' },
    ],
    recipeInstructions: [{ text: 'Cook everything.', ingredientReferences: [] }],
  }
  const unlabeled = unlabeledFoodsForRecipe(recipe, labels)
  assert.deepEqual(unlabeled, [{ id: 'f2', name: 'cumin' }])
  const gaps = recipeGaps(recipe, {
    unlabeledFoodsCount: unlabeled.length,
    hasNutrition: false,
  })
  assert.deepEqual(gaps, [
    'missing_category',
    'missing_cook_time',
    'missing_image',
    'missing_nutrition',
    '1_unlinked_ingredient',
    '1_unlabeled_food',
    'missing_step_ingredient_links',
  ])
})

test('groupCookNotes classifies reviewed vs pending notes and honors onlyPending', () => {
  const dayOf = (d) => d.toISOString().slice(0, 10)
  const events = [
    // Review recorded AFTER `until` still marks Tuesday's Chili cook as reviewed
    {
      recipeId: 'r-chili',
      eventType: 'info',
      subject: RECIPE_UPDATE_SUBJECT,
      eventMessage: 'Increased simmer 20 -> 30 min',
      at: new Date('2026-11-26T15:00:00Z'),
    },
    // New Friday cook note with no review after it
    {
      recipeId: 'r-pasta',
      eventType: 'comment',
      subject: 'Cook notes',
      eventMessage: '- 6:30 PM, step 2: Sauce was thin',
      at: new Date('2026-11-25T23:30:00Z'),
    },
    // Tuesday Chili cook note
    {
      recipeId: 'r-chili',
      eventType: 'comment',
      subject: 'Cook notes',
      eventMessage: '- 6:15 PM, step 4: Needed 10 more min',
      at: new Date('2026-11-24T23:15:00Z'),
    },
  ]
  const opts = {
    start: new Date('2026-11-24T00:00:00Z'),
    end: new Date('2026-11-26T00:00:00Z'),
    dayOf,
  }
  const all = groupCookNotes(events, opts)
  assert.equal(all.length, 2)
  assert.equal(all[0].recipeId, 'r-pasta')
  assert.equal(all[0].status, 'pending')
  assert.equal(all[0].reviewedAt, undefined)
  assert.equal(all[1].recipeId, 'r-chili')
  assert.equal(all[1].status, 'reviewed')
  assert.equal(all[1].reviewedAt, '2026-11-26T15:00:00.000Z')

  const pendingOnly = groupCookNotes(events, { ...opts, onlyPending: true })
  assert.equal(pendingOnly.length, 1)
  assert.equal(pendingOnly[0].recipeId, 'r-pasta')
})

test('mergeUpdatedIngredients re-parses a resent line whose ingredient no longer says it', () => {
  const banana = {
    referenceId: 'ref-1',
    quantity: 2,
    food: { id: 'f1', name: 'banana' },
    note: '',
    display: '2 bananas',
    originalText: '2 bananas, fresh or frozen',
  }
  const merge = (ing, line) => mergeUpdatedIngredients([ing], [line], [undefined], () => 'new')[0]

  // The parse lost "fresh or frozen": parse again, keeping the step link.
  const lost = merge(banana, '2 bananas, fresh or frozen')
  assert.equal(lost.food, undefined)
  assert.equal(lost.note, '2 bananas, fresh or frozen')
  assert.equal(lost.referenceId, 'ref-1')

  // The amount was edited since.
  const edited = { ...banana, quantity: 3, note: 'fresh or frozen', display: '3 bananas fresh or frozen' }
  assert.equal(merge(edited, '2 bananas, fresh or frozen').food, undefined)

  // Same meaning in Mealie's wording: keep the parsed fields and food link.
  const flour = {
    referenceId: 'ref-2',
    quantity: 1.5,
    unit: { id: 'u1', name: 'cup' },
    food: { id: 'f2', name: 'flour' },
    note: 'sifted',
    display: '1 ¹/₂ cups flour sifted',
  }
  for (const line of ['1 1/2 cups flour, sifted', '1½ cups of flour, sifted', '1.5 cups flour, sifted']) {
    assert.equal(merge({ ...flour, originalText: line }, line).food?.id, 'f2', line)
  }
})

test('flattenIngredients with a Sauce section preserves exact 0-based step refs', () => {
  const { lines, titles } = flattenIngredients([
    '8 oz lo mein noodles',
    '1 tbsp neutral oil',
    '3 cloves garlic, minced',
    '1 tbsp fresh ginger, grated',
    '2 carrots, julienned',
    '4 cups green cabbage, shredded',
    '1 red bell pepper, sliced',
    '3 scallions, sliced',
    {
      section: 'Sauce',
      ingredients: [
        '3 tbsp soy sauce',
        '1 tbsp oyster sauce',
        '1 tsp brown sugar',
        '1 tbsp toasted sesame oil',
      ],
    },
  ])
  assert.equal(lines.length, 12)
  assert.equal(titles[8], 'Sauce')
  assert.equal(titles[9], undefined)

  const saved = lines.map((line, i) => ({
    referenceId: `ref-${i}`,
    note: line,
    title: titles[i] ?? '',
  }))
  const { instructions, invalidIndexes } = buildMealieInstructions(
    [
      { text: 'Boil noodles and toss with sesame oil.', ingredients: [0, 11] },
      { text: 'Whisk the sauce.', ingredients: [8, 9, 10] },
    ],
    saved,
  )
  assert.deepEqual(invalidIndexes, [])
  const formatted = formatInstructions(instructions, saved)
  assert.deepEqual(formatted[0].ingredients, [0, 11])
  assert.deepEqual(formatted[1].ingredients, [8, 9, 10])
})

test('flattenIngredients skips blank lines and findOutOfRangeIngredientIndexes catches bad refs', () => {
  const { lines, titles } = flattenIngredients([
    '1 cup flour',
    '   ',
    { section: 'Topping', ingredients: ['', '2 tbsp sugar', '1 tsp cinnamon'] },
  ])
  assert.deepEqual(lines, ['1 cup flour', '2 tbsp sugar', '1 tsp cinnamon'])
  assert.deepEqual(titles, [undefined, 'Topping', undefined])

  assert.deepEqual(
    findOutOfRangeIngredientIndexes(
      [
        { text: 'Step 1', ingredients: [0, 2] },
        { text: 'Step 2', ingredients: [3, 5, 3] },
      ],
      lines.length,
    ),
    [3, 5],
  )
  assert.deepEqual(
    findOutOfRangeIngredientIndexes([{ text: 'Step 1', ingredients: [0, 1, 2] }], lines.length),
    [],
  )
})
