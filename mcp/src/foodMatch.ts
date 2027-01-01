/**
 * Food-name normalization, core-food extraction, fuzzy-match validation,
 * alias-aware lookup, and duplicate food detection.
 *
 * Kept pure (no Mealie HTTP imports) so it can be unit-tested directly and
 * mirrored cleanly in the YesChef Android app.
 */

export type FoodLike = {
  id?: string | null
  name: string
  pluralName?: string | null
  abbreviation?: string | null
  aliases?: { name?: string | null }[] | null
  labelId?: string | null
  label?: { id?: string | null; name?: string | null } | null
  householdsWithIngredientFood?: string[] | null
}

export type UnitLike = {
  id?: string | null
  name?: string | null
  pluralName?: string | null
  abbreviation?: string | null
}

/** Units to strip from a line even when the parser read the unit differently. */
const COMMON_UNITS = [
  'fluid ounce', 'fl oz', 'tablespoon', 'teaspoon', 'kilogram', 'milliliter',
  'millilitre', 'package', 'bottle', 'handful', 'gallon', 'jigger', 'splash',
  'bundle', 'bunch', 'clove', 'ounce', 'pound', 'quart', 'slice', 'piece',
  'sprig', 'stick', 'pinch', 'stalk', 'head', 'liter', 'litre', 'pint', 'tbsp',
  'drop', 'dash', 'part', 'shot', 'gram', 'cup', 'tsp', 'tbs', 'can', 'jar',
  'pkg', 'bag', 'box', 'oz', 'lb', 'kg', 'ml', 'qt', 'pt', 'g', 'l',
]

/** Leading size/prep/cut/state words that should not become part of a food's name. */
const LEADING_PREP_WORDS = new Set([
  'large', 'medium', 'small', 'big', 'jumbo', 'extra', 'whole', 'ripe',
  'fresh', 'freshly', 'finely', 'roughly', 'thinly', 'coarsely', 'lightly',
  'chopped', 'diced', 'minced', 'sliced', 'shredded', 'grated', 'crushed',
  'peeled', 'cubed', 'halved', 'quartered', 'trimmed', 'rinsed', 'drained',
  'melted', 'softened', 'beaten', 'divided', 'seeded', 'cored', 'julienned',
  'boneless', 'skinless', 'pitted', 'deveined', 'cooked', 'uncooked', 'raw',
  'chilled', 'cold', 'warm', 'hot', 'room', 'temperature', 'heaping', 'level',
  'packed', 'optional', 'organic', 'natural', 'pure', 'local', 'quality',
])

/**
 * Trailing prep/state words that the ingredient parser leaves on a food name
 * when no comma separates them ("1 cup butter divided" -> "butter divided").
 */
const TRAILING_PREP_WORDS = new Set([
  'chopped', 'diced', 'minced', 'sliced', 'shredded', 'grated', 'crushed',
  'peeled', 'cubed', 'halved', 'quartered', 'trimmed', 'rinsed', 'drained',
  'melted', 'softened', 'beaten', 'divided', 'seeded', 'cored', 'julienned',
  'toasted', 'pitted', 'deveined', 'optional', 'finely', 'roughly', 'thinly',
  'coarsely', 'freshly',
])

/** Removes trailing prep words from a food phrase, always keeping at least one word. */
export function stripTrailingPrep(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean)
  let stripped = false
  while (words.length > 1) {
    const w = words[words.length - 1].toLowerCase().replace(/[^a-z]+$/, '')
    if (TRAILING_PREP_WORDS.has(w)) {
      words.pop()
      stripped = true
    } else if (stripped && (w === 'and' || w === 'or')) {
      words.pop()
    } else {
      break
    }
  }
  return words.join(' ')
}

/**
 * Qualifiers that do not change what food an ingredient is when matching against
 * an existing Mealie food with the same head noun (e.g. "unsalted butter" -> "butter",
 * "extra-virgin olive oil" -> "olive oil", "kosher salt" -> "salt").
 *
 * Deliberately excludes colors and flavor/source modifiers ("peanut", "chicken",
 * "simple", "maple", "coconut", "brown", "red", "black") so distinct foods like
 * "peanut butter" vs "butter" or "simple syrup" vs "maple syrup" are never conflated.
 */
const HARMLESS_QUALIFIERS = new Set([
  'organic', 'natural', 'pure', 'local', 'raw', 'unbleached', 'unenriched',
  'plain', 'unflavored', 'unsweetened', 'unsalted', 'salted', 'kosher',
  'fine', 'coarse', 'flaky', 'table', 'iodized', 'extra', 'virgin',
  'cold', 'pressed', 'expeller', 'low', 'reduced', 'sodium', 'fat', 'free',
  'nonfat', 'lean', 'grass', 'fed', 'pasture', 'raised', 'wild', 'caught',
  'italian', 'flat', 'leaf', 'curly', 'english', 'persian', 'fresh', 'dried',
])

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Products whose name starts with a prep word, so the word is part of what you
 * buy: a can of crushed tomatoes is not fresh tomatoes. Matched as whole words,
 * singular or plural, anywhere in the line; the core food runs from the product
 * to the next comma ("crushed red pepper flakes"). "Fresh" before it opts out.
 */
const PREP_NAMED_PRODUCTS = [
  'crushed tomato', 'diced tomato', 'whole peeled tomato', 'peeled tomato',
  'stewed tomato', 'crushed pineapple', 'crushed red pepper', 'shredded coconut',
]

const PREP_NAMED_PRODUCT_RE = new RegExp(
  `(?:^|[^a-z])(${PREP_NAMED_PRODUCTS.map((p) => {
    const words = p.split(' ')
    const last = words.pop()!
    const lastRe = last.endsWith('o') ? `${last}(?:es)?` : `${last}s?`
    return [...words.map(escapeRe), lastRe].join(' +')
  }).join('|')})(?![a-z])`,
)

/** Conservative English singularizer for food words (keeps hummus, asparagus, swiss, etc.). */
export function singularWord(w: string): string {
  if (w.length <= 3) return w
  if (w.endsWith('ies') && w.length > 4) return w.slice(0, -3) + 'y'
  if (w.endsWith('oes') && w.length > 4) return w.slice(0, -2)
  if (/(?:ch|sh|x|z)es$/.test(w) && w.length > 4) return w.slice(0, -2)
  if (w.endsWith('s') && !/(?:ss|us|is)$/.test(w)) return w.slice(0, -1)
  return w
}

/** Canonical comparison key: lowercase, punctuation/hyphens collapsed, head noun singularized. */
export function normalizeFoodKey(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/['’]/g, "'")
    .replace(/[-–—/.,]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return ''
  const tokens = cleaned.split(' ')
  tokens[tokens.length - 1] = singularWord(tokens[tokens.length - 1])
  return tokens.join(' ')
}

/** All normalized keys under which a Mealie food can match (name, plural, abbreviation, aliases). */
export function foodKeys(food: FoodLike): string[] {
  const raw: (string | null | undefined)[] = [
    food.name,
    food.pluralName,
    food.abbreviation,
    ...(food.aliases ?? []).map((a) => a?.name),
  ]
  const out = new Set<string>()
  for (const s of raw) {
    if (!s?.trim()) continue
    const k = normalizeFoodKey(s)
    if (k) out.add(k)
  }
  return [...out]
}

/**
 * Extracts the core food phrase from a free-text ingredient line by stripping
 * quantities, units, parentheticals, notes, and leading prep/size modifiers.
 */
export function extractCoreFood(
  input: string,
  note?: string | null,
  unit?: UnitLike | null,
): string | undefined {
  let t = input.trim().toLowerCase()
  if (!t) return undefined
  t = t.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
  // A product named with a prep word ("crushed tomatoes") is the food, even
  // when the parser put the prep word in the note.
  const dashless = t.replace(/[-–—]/g, ' ')
  const product = dashless.match(PREP_NAMED_PRODUCT_RE)
  if (product) {
    const from = product.index! + product[0].length - product[1].length
    const rest = dashless.slice(from).split(/[,;]/)[0].replace(/\s+/g, ' ')
    const core = stripTrailingPrep(rest.trim())
    if (
      !/\bfresh\b/.test(dashless.slice(0, from)) &&
      /^[a-z][a-z' -]*$/.test(core) &&
      core.split(' ').length <= 6
    )
      return core
  }
  const normNote = note?.trim().toLowerCase() ?? ''
  if (normNote && t.includes(normNote)) {
    // Only strip the note when it isn't the entire line.
    const without = t.replace(normNote, ' ').trim()
    if (without.replace(/[,;\s]+/g, '')) t = without
    // An alternative in the note can leave its "or" behind.
    t = t.replace(/^([\s\d./]*)or\s+/, '$1').replace(/\s+or$/, '')
  }
  t = t.split(/[,;]/)[0]
  t = t.replace(/^[\s\d./\-–—¼½¾⅓⅔⅛⅜⅝⅞]+/, ' ').trim()
  t = t.replace(/^(?:a|an)\s+/, '')

  const unitNames = [
    unit?.name,
    unit?.pluralName,
    unit?.abbreviation,
    ...COMMON_UNITS,
  ]
    .filter((n): n is string => typeof n === 'string' && Boolean(n.trim()))
    .map((n) => n.trim().toLowerCase())
    .sort((a, b) => b.length - a.length)

  for (const u of unitNames) {
    const m = t.match(new RegExp(`^${escapeRe(u)}(?:s|es)?\\.?(\\s+|$)`))
    if (m) {
      t = t.slice(m[0].length)
      break
    }
  }
  t = t.replace(/^of\s+/, '').replace(/\s+/g, ' ').trim()

  // Strip leading size/prep/cut words, always keeping at least one token.
  const words = t.split(' ').filter(Boolean)
  while (words.length > 1) {
    const w = words[0].replace(/^-+|-+$/g, '')
    if (w === 'room' && words[1] === 'temperature' && words.length > 2) {
      words.splice(0, 2)
      continue
    }
    if (LEADING_PREP_WORDS.has(w)) {
      words.shift()
      continue
    }
    break
  }
  t = stripTrailingPrep(words.join(' '))
  if (!t || words.length > 5 || !/^[a-z][a-z' -]*$/.test(t)) return undefined
  return t
}

/**
 * Checks whether a Mealie food matched by the parser genuinely represents the
 * ingredient line, guarding against fuzzy mismatches ("simple syrup" -> "maple syrup",
 * "peanut butter" -> "butter", "chicken broth" -> "chicken", "olive oil" -> "olive")
 * while honoring Mealie aliases, plurals, hyphens, and safe qualifiers
 * ("unsalted butter" -> "butter", "extra-virgin olive oil" -> "olive oil").
 */
export function isGoodFoodMatch(
  input: string,
  food: FoodLike,
  note?: string | null,
  unit?: UnitLike | null,
): boolean {
  const keys = foodKeys(food)
  if (!keys.length) return false

  const core = extractCoreFood(input, note, unit)
  if (!core) {
    // Couldn't extract cleanly; fall back to whole-word containment on the line.
    const lineKey = normalizeFoodKey(input)
    return keys.some((k) => {
      const re = new RegExp(`(^| )${escapeRe(k)}( |$)`)
      return re.test(lineKey)
    })
  }

  const coreKey = normalizeFoodKey(core)
  if (keys.includes(coreKey)) return true

  const coreTokens = coreKey.split(' ')
  const coreHead = coreTokens[coreTokens.length - 1]

  for (const fk of keys) {
    const foodTokens = fk.split(' ')
    const foodHead = foodTokens[foodTokens.length - 1]
    // Head nouns must agree ("broth" != "chicken", "oil" != "olive", "juice" != "lime").
    if (foodHead !== coreHead) continue

    // Case 1: food is a narrower suffix/subset of core (e.g. "unsalted butter" -> "butter").
    // Every extra word in core must be a harmless qualifier.
    if (foodTokens.every((t) => coreTokens.includes(t))) {
      const foodSet = new Set(foodTokens)
      const extras = coreTokens.filter((t) => !foodSet.has(t))
      if (extras.every((e) => HARMLESS_QUALIFIERS.has(e))) return true
    }

    // Case 2: core is a narrower subset of food with only harmless qualifiers on food
    // (e.g. "olive oil" -> "extra virgin olive oil").
    if (coreTokens.every((t) => foodTokens.includes(t))) {
      const coreSet = new Set(coreTokens)
      const extras = foodTokens.filter((t) => !coreSet.has(t))
      if (extras.every((e) => HARMLESS_QUALIFIERS.has(e))) return true
    }
  }

  return false
}

/**
 * Returns the line's own cleaned food phrase when the parser's matched food fails
 * `isGoodFoodMatch`, or undefined when the match is acceptable or can't be extracted.
 */
export function ownFoodTextForLine(
  input: string,
  food: FoodLike,
  note?: string | null,
  unit?: UnitLike | null,
): string | undefined {
  if (isGoodFoodMatch(input, food, note, unit)) return undefined
  return extractCoreFood(input, note, unit)
}

/**
 * Finds the best existing food in `foods` matching `name` (by exact normalized name,
 * pluralName, abbreviation, or alias). Prefers exact case-insensitive name matches first.
 */
export function findFoodInList<T extends FoodLike>(
  name: string,
  foods: T[],
): T | undefined {
  const exactLower = name.trim().toLowerCase()
  if (!exactLower) return undefined
  const direct = foods.find(
    (f) =>
      f.name.trim().toLowerCase() === exactLower ||
      (f.pluralName && f.pluralName.trim().toLowerCase() === exactLower) ||
      (f.abbreviation && f.abbreviation.trim().toLowerCase() === exactLower) ||
      (f.aliases ?? []).some(
        (a) => a?.name && a.name.trim().toLowerCase() === exactLower,
      ),
  )
  if (direct) return direct

  const targetKey = normalizeFoodKey(name)
  if (!targetKey) return undefined
  return foods.find((f) => foodKeys(f).includes(targetKey))
}

/**
 * Groups likely duplicate foods in Mealie (same normalized singular/hyphenated key,
 * or differing only by harmless qualifiers like "organic" / "unsalted").
 */
export function findDuplicateFoodGroups<T extends FoodLike>(
  foods: T[],
): { key: string; reason: 'exact_normalized' | 'qualifier_variant'; foods: T[] }[] {
  const byNorm = new Map<string, T[]>()
  for (const f of foods) {
    const k = normalizeFoodKey(f.name)
    if (!k) continue
    const list = byNorm.get(k) ?? []
    list.push(f)
    byNorm.set(k, list)
  }

  const results: {
    key: string
    reason: 'exact_normalized' | 'qualifier_variant'
    foods: T[]
  }[] = []
  const groupedIds = new Set<string>()

  for (const [key, list] of byNorm) {
    if (list.length > 1) {
      results.push({ key, reason: 'exact_normalized', foods: list })
      list.forEach((f) => f.id && groupedIds.add(f.id))
    }
  }

  // Also detect qualifier-only variants (e.g. "butter" & "unsalted butter", "garlic" & "fresh garlic").
  const byStripped = new Map<string, T[]>()
  for (const f of foods) {
    const k = normalizeFoodKey(f.name)
    if (!k) continue
    const tokens = k.split(' ')
    const stripped = tokens
      .filter((t, i) => i === tokens.length - 1 || !HARMLESS_QUALIFIERS.has(t))
      .join(' ')
    if (!stripped) continue
    const list = byStripped.get(stripped) ?? []
    list.push(f)
    byStripped.set(stripped, list)
  }
  for (const [key, list] of byStripped) {
    if (list.length <= 1) continue
    // Skip if every member was already in the same exact_normalized group.
    const distinctNorms = new Set(list.map((f) => normalizeFoodKey(f.name)))
    if (distinctNorms.size <= 1) continue
    results.push({ key, reason: 'qualifier_variant', foods: list })
  }

  return results.sort((a, b) => a.key.localeCompare(b.key))
}

/**
 * The words of an ingredient's old food name that its new food name lacks
 * ("frozen strawberries" -> "strawberry" loses "frozen"), minus any already in
 * the note. Mealie builds an ingredient's text from quantity, unit, food and
 * note, so these words would vanish from the line unless kept in the note.
 */
export function wordsLostWithFood(
  oldFoodName: string | null | undefined,
  newFood: FoodLike,
  note?: string | null,
): string {
  const words = (s: string | null | undefined) =>
    (s ?? '')
      .toLowerCase()
      .split(/[^a-z']+/)
      .filter(Boolean)
      .map(singularWord)
  const kept = new Set([
    ...words(newFood.name),
    ...words(newFood.pluralName),
    ...(newFood.aliases ?? []).flatMap((a) => words(a?.name)),
    ...words(note),
  ])
  const lost: string[] = []
  for (const raw of (oldFoodName ?? '').trim().split(/\s+/).filter(Boolean)) {
    const parts = raw.split('-')
    const missing = parts.filter((p) => {
      const w = words(p)
      return w.length > 0 && !w.every((x) => kept.has(x))
    })
    if (!missing.length) continue
    // Keep a hyphenated word whole unless only some of it is lost
    // ("whole-milk" -> "milk" keeps "whole").
    lost.push(missing.length === parts.length ? raw : missing.join('-'))
  }
  return lost.join(' ')
}

/** Words that carry no content of their own when checking what a line lost. */
const FILLER_WORDS = new Set([
  'a', 'an', 'the', 'of', 'and', 'or', 'to', 'plus',
  'half', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight',
  'nine', 'ten', 'eleven', 'twelve', 'dozen',
])

/** Content words of a text: lowercase, accents dropped, singular. */
function lineWords(s: string | null | undefined): string[] {
  return (
    (s ?? '')
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .match(/\p{L}[\p{L}']*/gu) ?? []
  ).map(singularWord)
}

/** Every word a structured ingredient can account for. */
function ingredientWords(ing: {
  food?: FoodLike | null
  unit?: UnitLike | null
  note?: string | null
  display?: string | null
}): Set<string> {
  const { food, unit } = ing
  return new Set(
    [
      food?.name,
      food?.pluralName,
      ...(food?.aliases ?? []).map((a) => a?.name),
      unit?.name,
      unit?.pluralName,
      unit?.abbreviation,
      ing.note,
      ing.display,
    ].flatMap(lineWords),
  )
}

/** Whether every content word of a line is still somewhere in the ingredient. */
export function ingredientHoldsLine(
  line: string,
  ing: Parameters<typeof ingredientWords>[0],
): boolean {
  const held = ingredientWords(ing)
  return lineWords(line).every((w) => held.has(w) || FILLER_WORDS.has(w))
}

/**
 * Mealie's parser moves an alternative ("fresh or frozen", "or broth") out of
 * the note into the ingredient's `substitutions`, or drops it when it resolves
 * to the ingredient's own food. Neither shows in the ingredient's text, so this
 * puts the line's own wording back in the note.
 *
 * Only wording around an "or" is restored, unless `hasSubstitutions` says the
 * parser did move something, so that typo fixes and the like aren't repeated.
 */
export function noteWithAlternatives(
  input: string,
  parsed: { food?: FoodLike | null; unit?: UnitLike | null; note?: string | null },
  hasSubstitutions = false,
): string {
  let note = parsed.note?.trim() ?? ''
  const held = ingredientWords(parsed)
  for (const u of COMMON_UNITS) for (const w of lineWords(u)) held.add(w)
  const isFiller = (w: string) => lineWords(w).every((x) => FILLER_WORDS.has(x))
  const isOr = (w: string | undefined) => w?.toLowerCase() === 'or'

  for (const segment of input.split(/[,;()[\]]/)) {
    const tokens = [...segment.matchAll(/[\p{L}\p{M}\p{N}'’%]+/gu)]
    const words = tokens.map((t) => t[0])
    const missing = words.map(
      (w) => !isFiller(w) && lineWords(w).some((x) => !held.has(x)),
    )
    for (let i = 0; i < words.length; i++) {
      if (!missing[i]) continue
      // Extend over missing words, bridging fillers between them.
      let end = i
      for (let j = i + 1; j < words.length; j++) {
        if (missing[j]) end = j
        else if (!isFiller(words[j])) break
      }
      const start = isOr(words[i - 1]) ? i - 1 : i
      const nearOr =
        words.slice(start, end + 1).some(isOr) || isOr(words[end + 1])
      i = end
      if (!nearOr && !hasSubstitutions) continue
      const text = segment.slice(
        tokens[start].index,
        tokens[end].index + words[end].length,
      )
      const line = input.toLowerCase()
      if (!note) note = text
      else if (line.includes(`${note} ${text}`.toLowerCase())) note = `${note} ${text}`
      else {
        const noteAt = line.indexOf(note.toLowerCase())
        note =
          noteAt > line.indexOf(text.toLowerCase())
            ? `${text}, ${note}`
            : `${note}, ${text}`
      }
    }
  }
  return note
}

/** Whether a Mealie food is marked "On Hand" for this household. */
export function isFoodOnHand(
  food: FoodLike | null | undefined,
  householdSlug: string,
): boolean {
  if (!food || !householdSlug) return false
  return (food.householdsWithIngredientFood ?? []).includes(householdSlug)
}

/**
 * Adds or removes `householdSlug` in Mealie's `householdsWithIngredientFood`
 * array without disturbing other households in the group.
 */
export function withHouseholdOnHand(
  existing: string[] | null | undefined,
  householdSlug: string,
  onHand: boolean,
): string[] {
  const next = new Set(
    (existing ?? []).filter((s): s is string => typeof s === 'string' && Boolean(s)),
  )
  if (onHand) next.add(householdSlug)
  else next.delete(householdSlug)
  return [...next]
}

export type StoreSectionAssignment = {
  section: string
  foods: string[]
}

/**
 * Resolves requested `{section, foods}` store-section assignments against ONLY
 * the foods actually linked on a recipe, so inline store-section assignment at
 * recipe save time never creates orphan foods in Mealie's catalog.
 */
export function matchRecipeFoodsForSections(
  recipeIngredients: any[],
  assignments: StoreSectionAssignment[],
) {
  const recipeFoods: (FoodLike & { id: string })[] = []
  const seenFoodIds = new Set<string>()
  for (const ing of recipeIngredients ?? []) {
    const f = ing?.food
    if (!f?.id || seenFoodIds.has(f.id)) continue
    seenFoodIds.add(f.id)
    recipeFoods.push(f)
  }

  const matchedByFoodId = new Map<
    string,
    { foodId: string; foodName: string; requested: string; section: string }
  >()
  const unmatched: { requested: string; section: string }[] = []

  for (const { section, foods } of assignments) {
    const sec = section.trim()
    if (!sec) continue
    for (const rawName of foods) {
      const requested = rawName.trim()
      if (!requested) continue
      const hit =
        recipeFoods.find((f) => f.id === requested) ??
        findFoodInList(requested, recipeFoods) ??
        recipeFoods.find((f) => isGoodFoodMatch(requested, f))
      if (hit) {
        matchedByFoodId.set(hit.id, {
          foodId: hit.id,
          foodName: hit.name,
          requested,
          section: sec,
        })
      } else {
        unmatched.push({ requested, section: sec })
      }
    }
  }

  return {
    matched: [...matchedByFoodId.values()],
    unmatched,
  }
}

/**
 * Filters a recipe's `recipeIngredient` array before passing `recipeIngredients`
 * to Mealie's add-recipe-to-shopping-list endpoint.
 *
 * Mealie disables its own `skip_on_hand` check whenever `recipeIngredients` is
 * explicitly provided, so this also excludes foods marked On Hand for the
 * current household alongside any names/ids in `skipFoods`.
 */
export function filterRecipeIngredientsForShopping(
  recipeIngredients: any[],
  opts: { skipFoods?: string[]; householdSlug?: string },
) {
  const rawSkips = (opts.skipFoods ?? [])
    .map((s) => s.trim())
    .filter(Boolean)
  const skipIdSet = new Set(rawSkips.map((s) => s.toLowerCase()))
  const skipNormKeys = new Set(
    rawSkips.map((s) => normalizeFoodKey(s)).filter(Boolean),
  )

  const kept: any[] = []
  const skipped: {
    text: string
    food?: string
    reason: 'onHand' | 'skipFoods'
  }[] = []

  for (const ing of recipeIngredients ?? []) {
    const text = String(
      ing?.display || ing?.originalText || ing?.note || ing?.food?.name || '',
    ).trim()
    const food: FoodLike | undefined = ing?.food ?? undefined

    if (opts.householdSlug && food?.id && isFoodOnHand(food, opts.householdSlug)) {
      skipped.push({ text, food: food.name, reason: 'onHand' })
      continue
    }

    let matchedSkip = false
    if (rawSkips.length) {
      if (food?.id) {
        matchedSkip =
          skipIdSet.has(food.id.toLowerCase()) ||
          rawSkips.some((s) => Boolean(findFoodInList(s, [food])))
      } else if (text) {
        const core = extractCoreFood(text, ing?.note, ing?.unit) ?? text
        const coreKey = normalizeFoodKey(core)
        matchedSkip = Boolean(coreKey && skipNormKeys.has(coreKey))
      }
    }

    if (matchedSkip) {
      skipped.push({ text, food: food?.name, reason: 'skipFoods' })
      continue
    }

    kept.push(ing)
  }

  return { kept, skipped }
}
