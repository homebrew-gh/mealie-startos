import test from 'node:test'
import assert from 'node:assert/strict'
import {
  extractCoreFood,
  filterRecipeIngredientsForShopping,
  findDuplicateFoodGroups,
  findFoodInList,
  ingredientHoldsLine,
  isFoodOnHand,
  isGoodFoodMatch,
  matchRecipeFoodsForSections,
  normalizeFoodKey,
  noteWithAlternatives,
  ownFoodTextForLine,
  stripTrailingPrep,
  withHouseholdOnHand,
  wordsLostWithFood,
} from '../dist/foodMatch.js'

test('normalizeFoodKey handles hyphens, plurals, and non-plural -us/-ss words', () => {
  assert.equal(normalizeFoodKey('All-Purpose Flour'), 'all purpose flour')
  assert.equal(normalizeFoodKey('Yellow Onions'), 'yellow onion')
  assert.equal(normalizeFoodKey('Cherry Tomatoes'), 'cherry tomato')
  assert.equal(normalizeFoodKey('Blackberries'), 'blackberry')
  assert.equal(normalizeFoodKey('Hummus'), 'hummus')
  assert.equal(normalizeFoodKey('Asparagus'), 'asparagus')
})

test('extractCoreFood strips quantities, units, notes, and leading size/prep words', () => {
  assert.equal(
    extractCoreFood('3 large finely chopped yellow onions, divided', 'divided'),
    'yellow onions',
  )
  assert.equal(
    extractCoreFood('1 lb boneless skinless chicken thighs, trimmed', 'trimmed'),
    'chicken thighs',
  )
  assert.equal(
    extractCoreFood('2 tbsp fresh cilantro, chopped', 'chopped'),
    'cilantro',
  )
  assert.equal(
    extractCoreFood('1 (15 oz) can black beans, drained and rinsed', 'drained and rinsed'),
    'black beans',
  )
  assert.equal(
    extractCoreFood('2 tbsp room temperature unsalted butter'),
    'unsalted butter',
  )
})

test('isGoodFoodMatch blocks false fuzzy matches and accepts aliases and safe qualifiers', () => {
  // Reject bad fuzzy matches even when the matched name is a substring
  assert.equal(isGoodFoodMatch('1 oz simple syrup', { name: 'maple syrup' }), false)
  assert.equal(
    ownFoodTextForLine('1 oz simple syrup', { name: 'maple syrup' }),
    'simple syrup',
  )
  assert.equal(isGoodFoodMatch('1 cup peanut butter', { name: 'butter' }), false)
  assert.equal(
    ownFoodTextForLine('1 cup peanut butter', { name: 'butter' }),
    'peanut butter',
  )
  assert.equal(isGoodFoodMatch('1 cup chicken broth', { name: 'chicken' }), false)
  assert.equal(isGoodFoodMatch('1 tbsp olive oil', { name: 'olive' }), false)
  assert.equal(isGoodFoodMatch('1/2 tsp red pepper flakes', { name: 'pepper' }), false)

  // Accept safe qualifiers with matching head noun
  assert.equal(isGoodFoodMatch('2 tbsp unsalted butter', { name: 'butter' }), true)
  assert.equal(
    isGoodFoodMatch('2 tbsp extra-virgin olive oil', { name: 'olive oil' }),
    true,
  )
  assert.equal(isGoodFoodMatch('1 tsp kosher salt', { name: 'salt' }), true)

  // Accept Mealie aliases and plural/hyphen variants
  assert.equal(
    isGoodFoodMatch('4 scallions, sliced', {
      name: 'green onion',
      aliases: [{ name: 'scallion' }],
    }),
    true,
  )
  assert.equal(
    isGoodFoodMatch('2 cups all-purpose flour', { name: 'all purpose flour' }),
    true,
  )
})

test('findFoodInList matches name, plural, abbreviation, alias, and normalized key', () => {
  const catalog = [
    { id: '1', name: 'green onion', aliases: [{ name: 'scallions' }, { name: 'spring onion' }] },
    { id: '2', name: 'all-purpose flour' },
    { id: '3', name: 'cherry tomato' },
  ]
  assert.equal(findFoodInList('scallion', catalog)?.id, '1')
  assert.equal(findFoodInList('Spring Onions', catalog)?.id, '1')
  assert.equal(findFoodInList('all purpose flour', catalog)?.id, '2')
  assert.equal(findFoodInList('cherry tomatoes', catalog)?.id, '3')
  assert.equal(findFoodInList('peanut butter', catalog), undefined)
})

test('findDuplicateFoodGroups clusters exact normalized and qualifier variants without conflating distinct foods', () => {
  const catalog = [
    { id: '1', name: 'onion' },
    { id: '2', name: 'onions' },
    { id: '3', name: 'butter' },
    { id: '4', name: 'unsalted butter' },
    { id: '5', name: 'peanut butter' },
    { id: '6', name: 'all-purpose flour' },
    { id: '7', name: 'all purpose flour' },
  ]
  const groups = findDuplicateFoodGroups(catalog)
  const onionGroup = groups.find((g) => g.key === 'onion')
  assert.equal(onionGroup?.reason, 'exact_normalized')
  assert.equal(onionGroup?.foods.length, 2)

  const flourGroup = groups.find((g) => g.key === 'all purpose flour')
  assert.equal(flourGroup?.reason, 'exact_normalized')
  assert.equal(flourGroup?.foods.length, 2)

  const butterGroup = groups.find((g) => g.key === 'butter')
  assert.equal(butterGroup?.reason, 'qualifier_variant')
  assert.deepEqual(
    butterGroup?.foods.map((f) => f.name).sort(),
    ['butter', 'unsalted butter'],
  )
})

test('trailing prep words without a comma do not become part of the food', () => {
  assert.equal(stripTrailingPrep('butter divided'), 'butter')
  assert.equal(stripTrailingPrep('black beans drained and rinsed'), 'black beans')
  assert.equal(stripTrailingPrep('divided'), 'divided')
  assert.equal(stripTrailingPrep('butter'), 'butter')
  assert.equal(extractCoreFood('4 tbsp butter divided'), 'butter')
  assert.equal(extractCoreFood('1 onion finely chopped'), 'onion')
  assert.ok(isGoodFoodMatch('4 tbsp butter divided', { name: 'butter' }))
  assert.equal(ownFoodTextForLine('1 cup sugar divided', { name: 'sugar' }), undefined)
})

test('products named with a prep word keep it ("crushed tomatoes" is not "tomato")', () => {
  const tomato = { name: 'tomato', pluralName: 'tomatoes' }
  assert.equal(extractCoreFood('1 (28 oz) can crushed tomatoes'), 'crushed tomatoes')
  // The AI parser can put the prep word in the note; it still counts.
  assert.equal(extractCoreFood('1 cup crushed tomatoes', 'crushed'), 'crushed tomatoes')
  assert.equal(extractCoreFood('1 tsp crushed red pepper flakes'), 'crushed red pepper flakes')
  assert.equal(extractCoreFood('1 can whole peeled tomatoes'), 'whole peeled tomatoes')
  assert.equal(isGoodFoodMatch('1 can crushed tomatoes', tomato), false)
  assert.equal(ownFoodTextForLine('1 cup crushed tomatoes', tomato, 'crushed'), 'crushed tomatoes')
  assert.equal(
    isGoodFoodMatch('1 can crushed tomatoes', { name: 'crushed tomatoes' }),
    true,
  )
  // Fresh tomatoes prepped in the recipe still match tomato.
  assert.equal(isGoodFoodMatch('2 tomatoes, diced', tomato, 'diced'), true)
  assert.equal(isGoodFoodMatch('2 fresh diced tomatoes', tomato), true)
  assert.equal(isGoodFoodMatch('3 cloves garlic, crushed', { name: 'garlic' }, 'crushed'), true)
})

test('wordsLostWithFood keeps words the new food name drops', () => {
  const strawberry = { name: 'strawberry', pluralName: 'strawberries' }
  assert.equal(wordsLostWithFood('frozen strawberries', strawberry), 'frozen')
  assert.equal(wordsLostWithFood('whole milk', { name: 'milk' }), 'whole')
  assert.equal(wordsLostWithFood('whole-milk', { name: 'milk' }), 'whole')
  assert.equal(wordsLostWithFood('baby spinach', { name: 'spinach' }), 'baby')
  assert.equal(wordsLostWithFood('tomato', { name: 'crushed tomatoes' }), '')
  assert.equal(wordsLostWithFood('frozen strawberries', strawberry, 'frozen, thawed'), '')
  assert.equal(wordsLostWithFood('Strawberries', strawberry), '')
})

test('noteWithAlternatives puts back an alternative the parser moved to substitutions', () => {
  const banana = { id: 'b', name: 'banana', pluralName: 'bananas' }
  const stock = { id: 's', name: 'chicken stock' }
  const cup = { name: 'cup' }
  const cases = [
    ['2 bananas, fresh or frozen', { food: banana }, 'fresh or frozen'],
    ['2 bananas (fresh or frozen)', { food: banana }, 'fresh or frozen'],
    ['2 bananas, fresh or frozen', { food: banana, note: 'fresh' }, 'fresh or frozen'],
    ['2 bananas, sliced, fresh or frozen', { food: banana, note: 'sliced' }, 'sliced, fresh or frozen'],
    ['2 fresh or frozen bananas, sliced', { food: banana, note: 'sliced' }, 'fresh or frozen, sliced'],
    ['1 cup chicken stock (or broth)', { food: stock, unit: cup }, 'or broth'],
    ['1 cup chicken stock or broth', { food: stock, unit: cup }, 'or broth'],
    // Nothing lost: the note is left alone.
    ['2 bananas, fresh or frozen', { food: banana, note: 'fresh or frozen' }, 'fresh or frozen'],
    ['2 bananas, fresh/frozen', { food: banana, note: 'fresh/frozen' }, 'fresh/frozen'],
    ['1 or 2 bananas', { food: banana }, ''],
    ['one or two bananas', { food: banana }, ''],
    ['2 cups or 1 lb bananas', { food: banana, unit: cup }, ''],
    // Not an alternative: corrected typos aren't repeated.
    ['2 bananna', { food: banana }, ''],
  ]
  for (const [line, parsed, want] of cases) {
    assert.equal(noteWithAlternatives(line, parsed), want, line)
  }
  assert.equal(
    noteWithAlternatives('2 bananas, plantains work too', { food: banana }, true),
    'plantains work too',
  )
})

test('a restored alternative still validates against the parsed food', () => {
  const stock = { id: 's', name: 'chicken stock' }
  const banana = { id: 'b', name: 'banana' }
  const cup = { name: 'cup' }
  assert.equal(
    ownFoodTextForLine('1 cup chicken stock or broth', stock, 'or broth', cup),
    undefined,
  )
  assert.equal(
    ownFoodTextForLine('2 fresh or frozen bananas', banana, 'fresh or frozen'),
    undefined,
  )
  assert.equal(
    ownFoodTextForLine('1 scallion or green onion', { name: 'green onion' }, 'scallion'),
    undefined,
  )
})

test('ingredientHoldsLine spots words the ingredient lost', () => {
  const banana = { name: 'banana' }
  assert.equal(ingredientHoldsLine('2 bananas, fresh or frozen', { food: banana }), false)
  assert.equal(
    ingredientHoldsLine('2 bananas, fresh or frozen', { food: banana, note: 'fresh or frozen' }),
    true,
  )
})

test('matchRecipeFoodsForSections matches only linked recipe foods without creating orphans', () => {
  const recipeIngredients = [
    { food: { id: 'f1', name: 'lo mein noodle' } },
    { food: { id: 'f2', name: 'green cabbage' } },
    { food: { id: 'f3', name: 'butter' } },
    { note: 'unlinked splash' },
  ]
  const res = matchRecipeFoodsForSections(recipeIngredients, [
    { section: 'Produce', foods: ['green cabbage'] },
    { section: 'International', foods: ['lo mein noodles', 'nonexistent spice'] },
    { section: 'Dairy', foods: ['unsalted butter'] },
  ])
  assert.deepEqual(
    res.matched.map((m) => [m.foodId, m.section]),
    [
      ['f2', 'Produce'],
      ['f1', 'International'],
      ['f3', 'Dairy'],
    ],
  )
  assert.deepEqual(res.unmatched, [
    { requested: 'nonexistent spice', section: 'International' },
  ])
})

test('withHouseholdOnHand and isFoodOnHand manage Mealie household slugs cleanly', () => {
  assert.deepEqual(withHouseholdOnHand(['other'], 'family', true), ['other', 'family'])
  assert.deepEqual(withHouseholdOnHand(['family', 'other'], 'family', true), ['family', 'other'])
  assert.deepEqual(withHouseholdOnHand(['family', 'other'], 'family', false), ['other'])
  assert.equal(isFoodOnHand({ name: 'water', householdsWithIngredientFood: ['family'] }, 'family'), true)
  assert.equal(isFoodOnHand({ name: 'water', householdsWithIngredientFood: ['other'] }, 'family'), false)
})

test('filterRecipeIngredientsForShopping skips skipFoods and household onHand foods safely', () => {
  const ingredients = [
    { display: '1¼ cups water', food: { id: 'f-water', name: 'water', householdsWithIngredientFood: [] } },
    { display: '1 tsp kosher salt', food: { id: 'f-salt', name: 'kosher salt', householdsWithIngredientFood: ['family'] } },
    { display: '1 cup coconut water', food: { id: 'f-coco', name: 'coconut water', householdsWithIngredientFood: [] } },
    { display: '2 scallions', food: { id: 'f-sc', name: 'green onion', aliases: [{ name: 'scallions' }], householdsWithIngredientFood: [] } },
    { display: '1/2 cup warm water', note: '1/2 cup warm water' },
    { display: '1 lb chicken thighs', food: { id: 'f-ch', name: 'chicken thighs', householdsWithIngredientFood: [] } },
  ]
  const { kept, skipped } = filterRecipeIngredientsForShopping(ingredients, {
    skipFoods: ['water', 'scallion'],
    householdSlug: 'family',
  })
  assert.deepEqual(
    kept.map((i) => i.food?.name),
    ['coconut water', 'chicken thighs'],
  )
  assert.deepEqual(skipped, [
    { text: '1¼ cups water', food: 'water', reason: 'skipFoods' },
    { text: '1 tsp kosher salt', food: 'kosher salt', reason: 'onHand' },
    { text: '2 scallions', food: 'green onion', reason: 'skipFoods' },
    { text: '1/2 cup warm water', food: undefined, reason: 'skipFoods' },
  ])
})
