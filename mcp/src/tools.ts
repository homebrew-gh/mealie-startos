import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import * as z from 'zod/v4'
import { mealie } from './mealie.js'
import { EATEN_SUBJECT, parseEatenMessage, summarizeEaten } from './eaten.js'
import {
  findOrCreateFood,
  findOrCreateLabel,
  listLabels,
  ownFoodText,
  parseLines,
  parseRecipe,
  sectionName,
} from './ingredients.js'
import { splitLines } from './split.js'
import {
  type StoreSectionAssignment,
  extractCoreFood,
  filterRecipeIngredientsForShopping,
  findDuplicateFoodGroups,
  findFoodInList,
  isFoodOnHand,
  isGoodFoodMatch,
  matchRecipeFoodsForSections,
  normalizeFoodKey,
  withHouseholdOnHand,
  wordsLostWithFood,
} from './foodMatch.js'
import {
  RECIPE_UPDATE_SUBJECT,
  buildMealieInstructions,
  ensureIngredientReferenceIds,
  findOutOfRangeIngredientIndexes,
  flattenIngredients,
  formatInstructions,
  groupCookNotes,
  ingredientEntry,
  instructionEntry,
  mergeUpdatedIngredients,
  parseServingsNumber,
  pruneOrphanedStepReferences,
  recipeGaps,
  unlabeledFoodsForRecipe,
} from './steps.js'
import {
  listOrganizers,
  ORGANIZING_SCHEME,
  resolveOrganizers,
} from './organizers.js'

const parserArg = z
  .enum(['openai', 'nlp', 'brute'])
  .optional()
  .describe(
    "Mealie's ingredient parser. 'openai' (default) uses the AI provider set in Mealie and falls back to 'nlp' if none is set up.",
  )

const parseArg = z
  .boolean()
  .optional()
  .describe(
    "Run Mealie's ingredient parser so each ingredient is linked to a food and unit (default true). Linked foods are what lets shopping lists sort by store section.",
  )

/** Parse a just-saved recipe's ingredients; never fail the save over it. */
async function parseAfterSave(slug: string, parse: boolean | undefined) {
  if (parse === false)
    return { recipe: await mealie('GET', `/recipes/${slug}`) }
  try {
    const r = await parseRecipe(slug)
    return {
      recipe: r.recipe,
      parsing: {
        parser: r.parser,
        parsed: r.parsed,
        splitLines: r.splitLines,
        createdFoods: r.createdFoods,
        createdUnits: r.createdUnits,
        rematchedFoods: r.rematchedFoods,
        lowConfidence: r.lowConfidence,
      },
    }
  } catch (err) {
    return {
      recipe: await mealie('GET', `/recipes/${slug}`),
      parsing: { error: String((err as Error).message ?? err) },
    }
  }
}

/**
 * How YesChef cooks a whole meal: every recipe planned in the same slot (same
 * date and meal) goes into one cook timeline, scheduled from each recipe's
 * prep and cook times.
 */
export const MEAL_GUIDANCE =
  'Keep each dish its own recipe: save a main and its sides as separate recipes, never merged into one, and put sides in the Sides category. ' +
  'To plan a meal, add the main and each side to the meal plan on the same date with the same entryType (for example all "dinner"); the YesChef app cooks everything in one slot as a single timeline. ' +
  'Set prepTime and cookTime on every recipe, because the timeline is scheduled from them.'

/**
 * ISO 8601 duration ("PT1H30M") to Mealie's stored text ("1 hour 30 minutes").
 * A zero duration (PT0M) becomes "0 minutes", so a no-cook recipe shows an
 * explicit zero rather than a blank that reads as "unknown".
 */
function isoToMealieTime(iso: string): string {
  const m = iso
    .trim()
    .match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i)
  if (!m || !m.slice(1).some(Boolean)) return iso.trim()
  const parts: string[] = []
  const add = (n: string | undefined, unit: string) => {
    const v = Number(n ?? 0)
    if (v) parts.push(`${v} ${unit}${v === 1 ? '' : 's'}`)
  }
  add(m[1], 'day')
  add(m[2], 'hour')
  add(m[3], 'minute')
  add(m[4], 'second')
  return parts.length ? parts.join(' ') : '0 minutes'
}

const durationArg = (what: string) =>
  z
    .string()
    .optional()
    .describe(
      `${what} as an ISO 8601 duration, e.g. PT15M or PT1H30M. Use PT0M for none (a no-cook sauce has cookTime PT0M).`,
    )

const categoriesArg = z
  .array(z.string())
  .optional()
  .describe(
    "Category names; replaces the recipe's categories. Missing ones are created. " +
      ORGANIZING_SCHEME,
  )

const tagsArg = z
  .array(z.string())
  .optional()
  .describe(
    "Tag names; replaces the recipe's tags. Missing ones are created. " +
      ORGANIZING_SCHEME,
  )

const SECTION_HELP =
  'An entry can also be a subheading with its ingredients, {"section": "Marinade", "ingredients": ["1/4 cup lime juice", ...]}, to group the lines that go into one part of the dish. Mix plain lines and sections in order; lines before the first section have no subheading.'

const INSTRUCTIONS_HELP =
  'One step object per entry: {"text": "...", "title"?: "Make the sauce", "summary"?: "Sear the steak", "ingredients"?: [0, 2]}. ' +
  'Include summary (short label for YesChef timers and cook notes) and ingredients (0-based indexes into the flattened ingredients list — do not count section headers) to wire Mealie ingredientReferences so cook mode\'s "You\'ll need" box is exact: ' +
  'include ONLY ingredients actually measured, prepped, or added in that step, and pass [] (or omit) for passive/finishing steps that introduce nothing new (preheating, simmering, flipping, baking, resting, slicing or serving already-cooked food) — do not re-list already-combined ingredients just because the step mentions the dish or sauce. ' +
  'Once at least one step has ingredientReferences, YesChef trusts them for the whole recipe and leaves [] steps clean. ' +
  'State step durations clearly in the text (e.g. "Simmer for 20 minutes") so timers and meal timelines pick them up. ' +
  'Split phased or nested timings into separate sequential steps whenever an action changes mid-cook (foil on/off, flipping, changing oven temp, adding toppings partway): e.g. instead of "Bake 40-48 min, covering with foil for at least 15 min", write Step 1 "Bake uncovered for 25-30 minutes until lightly golden" and Step 2 "Loosely tent with foil and continue baking for 15-18 minutes until set". One clear timing phase per step prevents confusing overlapping timers and keeps meal timelines accurate.'

const storeSectionAssignmentSchema = z.object({
  section: z.string().describe('Store section name, e.g. "Produce"'),
  foods: z
    .array(z.string())
    .min(1)
    .describe('Food names (or ids) to put in this section'),
})

const recipeStoreSectionsArg = z
  .array(storeSectionAssignmentSchema)
  .optional()
  .describe(
    'Optional store sections to assign to foods linked on this recipe right after parsing (e.g. [{"section": "Produce", "foods": ["green cabbage"]}, {"section": "International", "foods": ["lo mein noodles"]}]). Lets a new recipe land shelf-sorted in one call without extra set_food_store_section calls. Only matches foods linked on the recipe and never creates orphan foods.',
  )

const skipFoodsArg = z
  .array(z.string())
  .optional()
  .describe(
    'Food names or ids to exclude from the shopping list for this call (e.g. ["water", "olive oil"]). Foods marked On Hand via set_food_on_hand or update_food are always skipped automatically.',
  )

/** The current Mealie user's household slug (used for Mealie's On Hand food flag). */
async function currentHouseholdSlug(): Promise<string> {
  const h = await mealie<{ slug?: string }>('GET', '/households/self')
  if (!h?.slug) throw new Error('Could not determine current Mealie household')
  return h.slug
}

/**
 * Assigns requested store sections to foods actually linked on `recipe` (never
 * creating orphan foods), then returns the refreshed recipe if any food changed.
 */
async function applyRecipeStoreSections(
  recipe: any,
  assignments: StoreSectionAssignment[] | undefined,
) {
  if (!assignments?.length) return { recipe, storeSections: undefined }
  const { matched, unmatched } = matchRecipeFoodsForSections(
    recipe?.recipeIngredient ?? [],
    assignments,
  )
  const labelCache = new Map<string, { id: string; name: string; created: boolean }>()
  const assigned: {
    requested: string
    id: string
    name: string
    section: string
    sectionCreated: boolean
  }[] = []
  for (const m of matched) {
    const key = m.section.trim().toLowerCase()
    let cached = labelCache.get(key)
    if (!cached) {
      const { label, created } = await findOrCreateLabel(m.section)
      cached = { id: String(label.id), name: label.name, created }
      labelCache.set(key, cached)
    }
    const fullFood = await mealie<any>(
      'GET',
      `/foods/${encodeURIComponent(m.foodId)}`,
    )
    await mealie('PUT', `/foods/${encodeURIComponent(m.foodId)}`, {
      body: { ...fullFood, labelId: cached.id },
    })
    assigned.push({
      requested: m.requested,
      id: m.foodId,
      name: fullFood.name ?? m.foodName,
      section: cached.name,
      sectionCreated: cached.created,
    })
  }
  const freshRecipe = assigned.length
    ? await mealie('GET', `/recipes/${encodeURIComponent(recipe.slug)}`)
    : recipe
  return {
    recipe: freshRecipe,
    storeSections: {
      assigned,
      unmatched: unmatched.length ? unmatched : undefined,
    },
  }
}

/** The time fields of a PATCH body, from ISO 8601 durations. */
function timePatch(t: {
  prepTime?: string
  cookTime?: string
  totalTime?: string
}) {
  const patch: Record<string, string> = {}
  if (t.prepTime !== undefined) patch.prepTime = isoToMealieTime(t.prepTime)
  if (t.cookTime !== undefined) patch.performTime = isoToMealieTime(t.cookTime)
  if (t.totalTime !== undefined) patch.totalTime = isoToMealieTime(t.totalTime)
  return patch
}

/** Friendly nutrition names mapped to Mealie's fields, with the unit Mealie shows. */
const NUTRITION_FIELDS = {
  calories: ['calories', 'kcal'],
  protein: ['proteinContent', 'g'],
  carbs: ['carbohydrateContent', 'g'],
  fat: ['fatContent', 'g'],
  saturatedFat: ['saturatedFatContent', 'g'],
  transFat: ['transFatContent', 'g'],
  unsaturatedFat: ['unsaturatedFatContent', 'g'],
  fiber: ['fiberContent', 'g'],
  sugar: ['sugarContent', 'g'],
  sodium: ['sodiumContent', 'mg'],
  cholesterol: ['cholesterolContent', 'mg'],
} as const
type NutritionKey = keyof typeof NUTRITION_FIELDS
type Nutrition = Partial<Record<NutritionKey, number | null>>

const nutritionArg = z
  .object(
    Object.fromEntries(
      Object.entries(NUTRITION_FIELDS).map(([k, [, unit]]) => [
        k,
        z
          .number()
          .nonnegative()
          .nullable()
          .optional()
          .describe(`${unit} per serving; null clears it`),
      ]),
    ) as Record<NutritionKey, z.ZodOptional<z.ZodNullable<z.ZodNumber>>>,
  )
  .optional()
  .describe(
    'Nutrition facts per serving, as plain numbers (calories in kcal, sodium and cholesterol in mg, the rest in grams). Only the fields you pass change. Estimate from the ingredients and servings if no label is given, and say it is an estimate in the description or a note.',
  )

/**
 * The PATCH fields that set a recipe's nutrition: the current values merged
 * with the given ones, plus the setting that shows nutrition on the recipe.
 */
function nutritionPatch(current: any, n: Nutrition) {
  const nutrition: Record<string, string | null> = { ...(current.nutrition ?? {}) }
  for (const [k, v] of Object.entries(n)) {
    if (v === undefined) continue
    const field = NUTRITION_FIELDS[k as NutritionKey][0]
    nutrition[field] = v === null ? null : String(Math.round(v * 10) / 10)
  }
  return {
    nutrition,
    settings: { ...(current.settings ?? {}), showNutrition: true },
  }
}

function nutritionDetail(r: any) {
  const out: Record<string, number> = {}
  for (const [k, [field]] of Object.entries(NUTRITION_FIELDS)) {
    const v = parseFloat(r.nutrition?.[field])
    if (!Number.isNaN(v)) out[k] = v
  }
  return Object.keys(out).length ? out : undefined
}

const toolsArg = z
  .array(z.string())
  .optional()
  .describe(
    'Kitchen equipment/tool names (e.g. "Dutch oven", "Sheet pan", "Immersion blender"); replaces the recipe\'s tools. Missing ones are created.',
  )

const ratingArg = z
  .number()
  .min(0)
  .max(5)
  .optional()
  .describe('Recipe rating from 0 to 5 (0 clears it)')

/** Sets a recipe's categories, tags, and/or tools by name, creating missing ones. */
async function setOrganizers(
  slug: string,
  categories: string[] | undefined,
  tags: string[] | undefined,
  tools?: string[] | undefined,
) {
  const patch: Record<string, unknown> = {}
  const created: { categories?: string[]; tags?: string[]; tools?: string[] } = {}
  if (categories) {
    const r = await resolveOrganizers('categories', categories)
    patch.recipeCategory = r.organizers
    if (r.created.length) created.categories = r.created
  }
  if (tags) {
    const r = await resolveOrganizers('tags', tags)
    patch.tags = r.organizers
    if (r.created.length) created.tags = r.created
  }
  if (tools) {
    const r = await resolveOrganizers('tools', tools)
    patch.tools = r.organizers
    if (r.created.length) created.tools = r.created
  }
  if (!Object.keys(patch).length) return undefined
  await mealie('PATCH', `/recipes/${encodeURIComponent(slug)}`, {
    body: patch,
  })
  return created
}

/** When this household last made a recipe, or undefined. */
async function lastMade(slug: string): Promise<string | undefined> {
  try {
    const r = await mealie(
      'GET',
      `/households/self/recipes/${encodeURIComponent(slug)}`,
    )
    return r?.lastMade ?? undefined
  } catch {
    return undefined
  }
}

/** YYYY-MM-DD of a moment in the box's time zone. */
function localDay(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** A Mealie timestamp; ones without an offset are UTC. */
function eventTime(ts: string): Date {
  return new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(ts) ? ts : `${ts}Z`)
}

const json = (value: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
})

const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .describe('Date as YYYY-MM-DD')

const entryType = z
  .enum(['breakfast', 'lunch', 'dinner', 'side', 'snack', 'drink', 'dessert'])
  .describe(
    'Which meal of the day. Plan a side under the same meal as its main (e.g. "dinner"), not as "side", so they cook together.',
  )

const names = (xs: any[] | undefined) =>
  (xs ?? []).map((x) => x?.name).filter(Boolean)

function recipeSummary(r: any) {
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    description: r.description || undefined,
    tags: names(r.tags),
    categories: names(r.recipeCategory),
    totalTime: r.totalTime || undefined,
    rating: r.rating ?? undefined,
  }
}

function recipeDetail(r: any) {
  return {
    ...recipeSummary(r),
    servings: r.recipeServings || undefined,
    yield: r.recipeYield || undefined,
    prepTime: r.prepTime || undefined,
    cookTime: r.performTime || r.cookTime || undefined,
    nutrition: nutritionDetail(r),
    ingredients: (r.recipeIngredient ?? []).map(
      (i: any) => i.display || i.originalText || i.note || '',
    ),
    unlinkedIngredients:
      (r.recipeIngredient ?? []).filter(
        (i: any) => !i.food?.id && (i.originalText || i.note),
      ).length || undefined,
    instructions: (r.recipeInstructions ?? []).map((s: any) =>
      s.title ? `${s.title}: ${s.text}` : s.text,
    ),
    notes: (r.notes ?? []).map((n: any) =>
      n.title ? `${n.title}: ${n.text}` : n.text,
    ),
    tools: names(r.tools),
    source: r.orgURL || undefined,
    hasImage: Boolean(r.image),
  }
}

/** How many recipes and shopping list items are linked to a food. */
async function foodUsage(foodId: string, items?: any[]) {
  const [r, all] = await Promise.all([
    mealie('GET', '/recipes', { query: { foods: [foodId], perPage: 50 } }),
    items ?? shoppingItems(),
  ])
  const recipes = (r.items ?? []).map((x: any) => x.slug as string)
  return {
    recipeCount: (r.total as number | undefined) ?? recipes.length,
    recipes,
    shoppingItemCount: all.filter((i: any) => (i.foodId ?? i.food?.id) === foodId)
      .length,
  }
}

async function shoppingItems(): Promise<any[]> {
  const r = await mealie('GET', '/households/shopping/items', {
    query: { perPage: -1 },
  })
  return r.items ?? []
}

/** A recipe's detail with indexed ingredients, linked foods, store sections, structured steps, and completeness signals. */
async function recipeWithLinks(r: any) {
  const labels = await listLabels()
  const detail = recipeDetail(r)
  const unlabeledFoods = unlabeledFoodsForRecipe(r, labels)
  const gaps = recipeGaps(r, {
    unlabeledFoodsCount: unlabeledFoods.length,
    hasNutrition: Boolean(detail.nutrition),
  })
  return {
    ...detail,
    ingredients: (r.recipeIngredient ?? []).map((i: any, index: number) => ({
      index,
      section: i.title || undefined,
      text: i.display || i.originalText || i.note || '',
      food: i.food?.id ? { id: i.food.id, name: i.food.name } : undefined,
      storeSection: i.food?.id ? sectionName(i.food, labels) : undefined,
    })),
    instructions: formatInstructions(r.recipeInstructions, r.recipeIngredient),
    unlabeledFoods: unlabeledFoods.length ? unlabeledFoods : undefined,
    gaps: gaps.length ? gaps : undefined,
  }
}

function itemSummary(i: any, recipeNames?: Map<string, string>) {
  const recipes = (i.recipeReferences ?? [])
    .map((ref: any) => recipeNames?.get(ref?.recipeId) ?? ref?.recipe?.name)
    .filter(Boolean)
  return {
    id: i.id,
    item: i.display || i.note || i.food?.name || '',
    quantity: i.quantity,
    checked: i.checked,
    storeSection: i.label?.name ?? undefined,
    food: i.food?.name ?? undefined,
    recipes: recipes.length ? [...new Set(recipes)] : undefined,
  }
}

export function registerTools(server: McpServer) {
  // ---------------- Recipes ----------------
  server.registerTool(
    'search_recipes',
    {
      title: 'Search recipes',
      description:
        'Search the Mealie recipe collection by text (name, description, ingredients). Leave query empty to list recipes. Returns summaries; use get_recipe for the full recipe.',
      inputSchema: {
        query: z.string().optional().describe('Search text'),
        tags: z
          .array(z.string())
          .optional()
          .describe('Only recipes with these tag slugs or ids'),
        categories: z
          .array(z.string())
          .optional()
          .describe('Only recipes in these category slugs or ids'),
        foods: z
          .array(z.string())
          .optional()
          .describe(
            'Only recipes with an ingredient linked to any of these food ids (from list_foods)',
          ),
        page: z.number().int().min(1).optional(),
        perPage: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe('Default 20'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query, tags, categories, foods, page, perPage }) => {
      const r = await mealie('GET', '/recipes', {
        query: {
          search: query,
          tags,
          categories,
          foods,
          page: page ?? 1,
          perPage: perPage ?? 20,
          orderBy: query ? undefined : 'name',
          orderDirection: query ? undefined : 'asc',
        },
      })
      return json({
        page: r.page,
        totalPages: r.totalPages ?? r.total_pages,
        total: r.total,
        recipes: (r.items ?? []).map(recipeSummary),
      })
    },
  )

  server.registerTool(
    'get_recipe',
    {
      title: 'Get recipe',
      description:
        'Get one recipe with its indexed ingredients, structured instructions (index, optional title/summary, text, and linked 0-based ingredient indexes), notes, categories, tags, prep/cook/total times (Mealie text, e.g. "1 hour 30 minutes"), nutrition per serving (the same object and units create_recipe and update_recipe take), and when it was last made. Each ingredient includes the food it is linked to (id and name), its store section, and any subheading (section) it starts; unlabeledFoods lists linked foods that still have no store section, and gaps flags missing metadata (category, times, image, nutrition, unlinked/unlabeled foods, or step-ingredient links). Fields that are not set are left out, so use this to confirm what was saved.',
      inputSchema: {
        slug: z.string().describe('Recipe slug (or id) from search_recipes'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ slug }) => {
      const r = await mealie('GET', `/recipes/${encodeURIComponent(slug)}`)
      return json({
        ...(await recipeWithLinks(r)),
        lastMade: await lastMade(r.slug),
      })
    },
  )

  server.registerTool(
    'import_recipe_from_url',
    {
      title: 'Import recipe from a web page',
      description:
        "Have Mealie scrape a recipe web page and save it. Returns the new recipe's slug. If Mealie's AI provider is set up, it is used for pages the normal scraper can't read.",
      inputSchema: {
        url: z.url().describe('The recipe page URL'),
        includeTags: z
          .boolean()
          .optional()
          .describe("Also import the page's tags/keywords"),
        parseIngredients: parseArg,
      },
    },
    async ({ url, includeTags, parseIngredients }) => {
      const slug = await mealie<string>('POST', '/recipes/create/url', {
        body: { url, includeTags: includeTags ?? false },
      })
      const { recipe, parsing } = await parseAfterSave(slug, parseIngredients)
      return json({ slug, parsing, recipe: await recipeWithLinks(recipe) })
    },
  )

  server.registerTool(
    'create_recipe',
    {
      title: 'Create recipe',
      description:
        'Save a new recipe you have written or transcribed. Pass structured instruction objects ({text, title?, summary?, ingredients?}) so timers, cook notes, and YesChef\'s "You\'ll need" boxes are wired from the start. Returns the new slug. Give it a category and tags so it is filed in the cookbook. ' +
        ORGANIZING_SCHEME +
        ' ' +
        MEAL_GUIDANCE,
      inputSchema: {
        name: z.string(),
        description: z.string().optional(),
        ingredients: z
          .array(ingredientEntry)
          .describe(
            'One ingredient per entry, e.g. "2 cups flour". Put each food on its own entry: "salt, to taste" and "pepper, to taste", not "salt and pepper" (combined lines are split automatically when possible). ' +
              SECTION_HELP,
          ),
        instructions: z
          .array(instructionEntry)
          .describe(INSTRUCTIONS_HELP),
        servings: z.string().optional().describe('e.g. "4 servings"'),
        prepTime: durationArg('Hands-on prep time'),
        cookTime: durationArg('Cooking time'),
        totalTime: durationArg('Total time'),
        categories: categoriesArg,
        tags: tagsArg,
        tools: toolsArg,
        rating: ratingArg,
        nutrition: nutritionArg,
        notes: z
          .array(z.object({ title: z.string().optional(), text: z.string() }))
          .optional()
          .describe('Recipe notes, e.g. that the nutrition is an estimate'),
        allowDuplicateName: z
          .boolean()
          .optional()
          .describe(
            'Save even if a recipe with exactly this name exists (default false: the call fails and names the existing recipe, so a retry never makes a "(1)" copy)',
          ),
        sourceUrl: z.url().optional(),
        storeSections: recipeStoreSectionsArg,
        parseIngredients: parseArg,
      },
    },
    async (a) => {
      const { lines, titles } = flattenIngredients(a.ingredients)
      const outOfRange = findOutOfRangeIngredientIndexes(
        a.instructions,
        lines.length,
      )
      if (outOfRange.length) {
        throw new Error(
          `Step ingredient index(es) out of range: ${outOfRange.join(', ')} (flattened ingredients list has ${lines.length} item${lines.length === 1 ? '' : 's'}, valid indexes 0..${lines.length - 1}). Do not count section headers.`,
        )
      }
      if (!a.allowDuplicateName) {
        const found = await mealie('GET', '/recipes', {
          query: { search: a.name, perPage: 20 },
        })
        const same = (found.items ?? []).find(
          (r: any) => r.name?.trim().toLowerCase() === a.name.trim().toLowerCase(),
        )
        if (same) {
          throw new Error(
            `A recipe named "${same.name}" already exists (slug ${same.slug}). If an earlier create_recipe call saved it, finish it with update_recipe instead of creating it again; to save a second recipe with this name, pass allowDuplicateName: true.`,
          )
        }
      }
      const schemaOrg = {
        '@context': 'https://schema.org',
        '@type': 'Recipe',
        name: a.name,
        description: a.description,
        recipeIngredient: lines,
        recipeInstructions: a.instructions.map((step) => ({
          '@type': 'HowToStep',
          text: step.text,
        })),
        recipeYield: a.servings,
        prepTime: a.prepTime,
        cookTime: a.cookTime,
        totalTime: a.totalTime,
      }
      const slug = await mealie<string>(
        'POST',
        '/recipes/create/html-or-json',
        {
          body: {
            data: JSON.stringify(schemaOrg),
            url: a.sourceUrl,
            includeTags: false,
          },
        },
      )
      // The recipe is saved now. Later steps report problems instead of
      // failing the call, so a retry doesn't save a second copy.
      const warnings: string[] = []
      const step = async <T>(what: string, f: () => Promise<T>) => {
        try {
          return await f()
        } catch (err) {
          warnings.push(`${what}: ${(err as Error).message ?? err}`)
          return undefined
        }
      }
      // Mealie's JSON import doesn't keep the times, subheadings, or structured step fields, so set them directly.
      await step('Saving times, nutrition, notes, subheadings and structured steps', async () => {
        const extra: Record<string, unknown> = timePatch(a)
        const hasStructuredSteps = a.instructions.some(
          (s) => Boolean(s.title?.trim() || s.summary?.trim() || s.ingredients?.length),
        )
        const hasTitles = titles.some(Boolean)
        const servingsNum = parseServingsNumber(a.servings)
        const needsCurrent = Boolean(
          a.nutrition || hasTitles || hasStructuredSteps || servingsNum !== undefined,
        )
        const current = needsCurrent
          ? await mealie<any>('GET', `/recipes/${encodeURIComponent(slug)}`)
          : undefined
        if (a.nutrition && current) {
          Object.assign(extra, nutritionPatch(current, a.nutrition))
        }
        if (servingsNum !== undefined && current && !current.recipeServings) {
          extra.recipeServings = servingsNum
        }
        let savedIngredients: any[] = current?.recipeIngredient ?? []
        let ingredientsChanged = false
        if (hasTitles || hasStructuredSteps) {
          const withIds = ensureIngredientReferenceIds(savedIngredients)
          if (withIds.some((ing, i) => ing !== savedIngredients[i])) {
            ingredientsChanged = true
          }
          savedIngredients = withIds
        }
        if (hasTitles) {
          // The JSON import has no subheadings; put them on the saved lines.
          if (savedIngredients.length !== lines.length) {
            throw new Error(
              `Mealie saved ${savedIngredients.length} ingredients for ${lines.length} lines, so the subheadings were not set; set them with update_recipe`,
            )
          }
          savedIngredients = savedIngredients.map((ing, i) => ({
            ...ing,
            title: titles[i] ?? '',
          }))
          ingredientsChanged = true
        }
        if (ingredientsChanged) {
          extra.recipeIngredient = savedIngredients
        }
        if (hasStructuredSteps) {
          const built = buildMealieInstructions(
            a.instructions,
            savedIngredients,
            current?.recipeInstructions ?? [],
          )
          extra.recipeInstructions = built.instructions
          if (built.invalidIndexes.length) {
            warnings.push(
              `Ignored out-of-range step ingredient indexes: ${[...new Set(built.invalidIndexes)].join(', ')} (recipe has ${savedIngredients.length} ingredients)`,
            )
          }
        }
        if (a.notes?.length) {
          extra.notes = a.notes.map((n) => ({
            title: n.title ?? '',
            text: n.text,
          }))
        }
        if (a.rating !== undefined) {
          extra.rating = a.rating === 0 ? null : a.rating
        }
        if (Object.keys(extra).length) {
          await mealie('PATCH', `/recipes/${encodeURIComponent(slug)}`, {
            body: extra,
          })
        }
      })
      const createdOrganizers = await step('Setting categories, tags and tools', () =>
        setOrganizers(slug, a.categories, a.tags, a.tools),
      )
      const parsedRes = await parseAfterSave(slug, a.parseIngredients)
      let finalRecipe = parsedRes.recipe
      let storeSectionsResult: unknown
      if (a.storeSections?.length) {
        const applied = await step('Assigning store sections', () =>
          applyRecipeStoreSections(finalRecipe, a.storeSections),
        )
        if (applied) {
          finalRecipe = applied.recipe
          storeSectionsResult = applied.storeSections
        }
      }
      return json({
        slug,
        warnings: warnings.length
          ? [
              ...warnings,
              'The recipe is saved; fix these with update_recipe rather than creating it again.',
            ]
          : undefined,
        createdOrganizers,
        parsing: parsedRes.parsing,
        storeSections: storeSectionsResult,
        recipe: await recipeWithLinks(finalRecipe),
      })
    },
  )

  server.registerTool(
    'update_recipe',
    {
      title: 'Update recipe',
      description:
        "Change fields of an existing recipe. Only the fields you pass are changed. Ingredients, structured instructions ({text, title?, summary?, ingredients?}), notes, categories and tags, if given, replace the existing lists, so to add a tag pass the recipe's current tags plus the new one. To split a combined recipe into a main and a side, create the side with create_recipe, update this one to remove the side's ingredients and steps, and fix the meal plan. " +
        ORGANIZING_SCHEME +
        ' ' +
        MEAL_GUIDANCE,
      inputSchema: {
        slug: z.string(),
        name: z.string().optional(),
        description: z.string().optional(),
        servings: z
          .string()
          .optional()
          .describe('Text yield, e.g. "4 servings"'),
        prepTime: durationArg('Hands-on prep time'),
        cookTime: durationArg('Cooking time'),
        totalTime: durationArg('Total time'),
        ingredients: z
          .array(ingredientEntry)
          .optional()
          .describe(
            'Replaces all ingredients; one per entry, and one food per entry ("salt, to taste" and "pepper, to taste", not "salt and pepper"). ' +
              SECTION_HELP +
              ' To add subheadings to a recipe, pass all its ingredients again grouped into sections.',
          ),
        instructions: z
          .array(instructionEntry)
          .optional()
          .describe('Replaces all steps. ' + INSTRUCTIONS_HELP),
        notes: z
          .array(z.object({ title: z.string().optional(), text: z.string() }))
          .optional()
          .describe('Replaces all notes'),
        categories: categoriesArg,
        tags: tagsArg,
        tools: toolsArg,
        rating: ratingArg,
        nutrition: nutritionArg,
        changeSummary: z
          .string()
          .optional()
          .describe(
            'Optional concise note of what changed and why (e.g. "Increased bake time 25 -> 35 min per cook notes"). Saved to the recipe timeline as "Recipe updated", which also marks earlier cooking notes for this recipe as reviewed.',
          ),
        storeSections: recipeStoreSectionsArg,
        parseIngredients: parseArg,
      },
    },
    async ({
      slug,
      name,
      description,
      servings,
      prepTime,
      cookTime,
      totalTime,
      ingredients,
      instructions,
      notes,
      categories,
      tags,
      tools,
      rating,
      nutrition,
      changeSummary,
      storeSections,
      parseIngredients,
    }) => {
      const patch: Record<string, unknown> = {}
      const warnings: string[] = []
      if (name !== undefined) patch.name = name
      if (description !== undefined) patch.description = description
      if (rating !== undefined) patch.rating = rating === 0 ? null : rating
      if (servings !== undefined) {
        patch.recipeYield = servings
        const servingsNum = parseServingsNumber(servings)
        if (servingsNum !== undefined) patch.recipeServings = servingsNum
      }
      Object.assign(patch, timePatch({ prepTime, cookTime, totalTime }))
      const existing =
        nutrition || ingredients || instructions
          ? await mealie<any>('GET', `/recipes/${encodeURIComponent(slug)}`)
          : undefined
      if (nutrition && existing) {
        Object.assign(patch, nutritionPatch(existing, nutrition))
      }
      let nextIngredients: any[] | undefined
      if (ingredients) {
        const { lines, titles } = flattenIngredients(ingredients)
        nextIngredients = mergeUpdatedIngredients(
          existing?.recipeIngredient ?? [],
          lines,
          titles,
        )
        patch.recipeIngredient = nextIngredients
      }
      if (instructions) {
        let targetIngredients = nextIngredients ?? (existing?.recipeIngredient ?? [])
        const outOfRange = findOutOfRangeIngredientIndexes(
          instructions,
          targetIngredients.length,
        )
        if (outOfRange.length) {
          throw new Error(
            `Step ingredient index(es) out of range: ${outOfRange.join(', ')} (recipe has ${targetIngredients.length} ingredient${targetIngredients.length === 1 ? '' : 's'}, valid indexes 0..${targetIngredients.length - 1}). Do not count section headers.`,
          )
        }
        const withIds = ensureIngredientReferenceIds(targetIngredients)
        if (!nextIngredients && withIds.some((ing, i) => ing !== targetIngredients[i])) {
          patch.recipeIngredient = withIds
        }
        targetIngredients = withIds
        const built = buildMealieInstructions(
          instructions,
          targetIngredients,
          existing?.recipeInstructions ?? [],
        )
        patch.recipeInstructions = built.instructions
        if (built.invalidIndexes.length) {
          warnings.push(
            `Ignored out-of-range step ingredient indexes: ${[...new Set(built.invalidIndexes)].join(', ')} (recipe has ${targetIngredients.length} ingredients)`,
          )
        }
      } else if (nextIngredients) {
        const pruned = pruneOrphanedStepReferences(
          existing?.recipeInstructions ?? [],
          nextIngredients,
        )
        if (pruned) patch.recipeInstructions = pruned
      }
      if (notes)
        patch.notes = notes.map((n) => ({ title: n.title ?? '', text: n.text }))
      let current = slug
      if (Object.keys(patch).length) {
        const r = await mealie(
          'PATCH',
          `/recipes/${encodeURIComponent(slug)}`,
          { body: patch },
        )
        current = r.slug
      }
      const createdOrganizers = await setOrganizers(
        current,
        categories,
        tags,
        tools,
      )
      let finalRecipe: any
      let parsing: unknown
      if (!ingredients) {
        finalRecipe = await mealie('GET', `/recipes/${encodeURIComponent(current)}`)
      } else {
        const res = await parseAfterSave(current, parseIngredients)
        finalRecipe = res.recipe
        parsing = res.parsing
      }
      let storeSectionsResult: unknown
      if (storeSections?.length) {
        try {
          const applied = await applyRecipeStoreSections(
            finalRecipe,
            storeSections,
          )
          finalRecipe = applied.recipe
          storeSectionsResult = applied.storeSections
        } catch (err) {
          warnings.push(
            `Assigning store sections: ${(err as Error).message ?? err}`,
          )
        }
      }
      let changeLogged: boolean | undefined
      if (changeSummary?.trim() && finalRecipe?.id) {
        try {
          await mealie('POST', '/recipes/timeline/events', {
            body: {
              recipeId: finalRecipe.id,
              subject: RECIPE_UPDATE_SUBJECT,
              eventType: 'info',
              eventMessage: changeSummary.trim(),
              timestamp: new Date().toISOString(),
            },
          })
          changeLogged = true
        } catch (err) {
          warnings.push(
            `Logging change summary: ${(err as Error).message ?? err}`,
          )
        }
      }
      return json({
        warnings: warnings.length ? warnings : undefined,
        createdOrganizers,
        changeLogged,
        parsing,
        storeSections: storeSectionsResult,
        recipe: await recipeWithLinks(finalRecipe),
      })
    },
  )

  server.registerTool(
    'set_recipe_image',
    {
      title: 'Set recipe images',
      description:
        "Set or replace recipe photos. For one recipe give slug and imageUrl (a direct link to a JPEG, PNG or WebP image, or a page Mealie can find the image on; Mealie downloads it) or imageBase64 with its format. For several recipes give images, a list of {slug, imageUrl}, in one call. Mealie can be slow to download photos: anything not finished within about 40 seconds is reported as still_saving and keeps saving in the background, so check those later with get_recipe's hasImage instead of retrying.",
      inputSchema: {
        slug: z.string().optional().describe('Recipe slug from search_recipes'),
        imageUrl: z.url().optional().describe('Public URL of the image'),
        imageBase64: z
          .string()
          .optional()
          .describe('The image file itself, base64-encoded (no data: prefix needed)'),
        format: z
          .enum(['jpg', 'jpeg', 'png', 'webp'])
          .optional()
          .describe('Format of imageBase64 (default jpg)'),
        images: z
          .array(z.object({ slug: z.string(), imageUrl: z.url() }))
          .max(50)
          .optional()
          .describe('Several recipes at once, instead of slug and imageUrl'),
      },
    },
    async ({ slug, imageUrl, imageBase64, format, images }) => {
      type Job = { slug: string; imageUrl?: string; imageBase64?: string }
      let jobs: Job[]
      if (images?.length) {
        if (slug || imageUrl || imageBase64) {
          throw new Error('Give either images or slug with one image, not both.')
        }
        jobs = images
      } else {
        if (!slug) throw new Error('Give slug, or images for several recipes.')
        if (!imageUrl === !imageBase64) {
          throw new Error('Give exactly one of imageUrl or imageBase64.')
        }
        jobs = [{ slug, imageUrl, imageBase64 }]
      }
      const save = async (j: Job) => {
        const path = `/recipes/${encodeURIComponent(j.slug)}/image`
        if (j.imageUrl) {
          await mealie('POST', path, {
            body: { url: j.imageUrl },
            timeoutMs: 300_000,
          })
        } else {
          const data = j.imageBase64!.replace(/^data:[^;]+;base64,/, '')
          const bytes = Buffer.from(data, 'base64')
          if (!bytes.length) throw new Error('imageBase64 is empty or not base64.')
          const ext = format ?? 'jpg'
          const form = new FormData()
          form.append(
            'image',
            new Blob([bytes], { type: `image/${ext === 'jpg' ? 'jpeg' : ext}` }),
            `image.${ext}`,
          )
          form.append('extension', ext)
          await mealie('PUT', path, { form, timeoutMs: 300_000 })
        }
      }
      // A few at a time, so a big batch doesn't swamp Mealie.
      const status = new Map<string, { status: string; error?: string }>()
      const queue = [...jobs]
      const worker = async () => {
        for (let j = queue.shift(); j; j = queue.shift()) {
          status.set(j.slug, { status: 'saving' })
          try {
            await save(j)
            status.set(j.slug, { status: 'saved' })
          } catch (err) {
            status.set(j.slug, {
              status: 'failed',
              error: String((err as Error).message ?? err),
            })
          }
        }
      }
      const all = Promise.all(
        Array.from({ length: Math.min(3, jobs.length) }, worker),
      )
      await Promise.race([all, new Promise((r) => setTimeout(r, 40_000))])
      return json({
        results: jobs.map((j) => {
          const s = status.get(j.slug)
          return {
            slug: j.slug,
            status:
              !s || s.status === 'saving' ? 'still_saving' : s.status,
            error: s?.error,
          }
        }),
        note: jobs.some((j) => (status.get(j.slug)?.status ?? 'saving') === 'saving')
          ? 'Images marked still_saving keep saving in the background; check them with get_recipe (hasImage) in a minute instead of sending them again.'
          : undefined,
      })
    },
  )

  server.registerTool(
    'merge_foods',
    {
      title: 'Merge duplicate foods',
      description:
        'Merge duplicate foods (for example "scallions" and "green onion") into one. Every recipe ingredient and shopping list item linked to a duplicate is moved to the food you keep, then the duplicates are deleted. If the kept food has no store section, it takes the first one a duplicate had. By default, each merged duplicate\'s name is added as an alias on the kept food so future imports match it automatically. Find duplicates with find_duplicate_foods or list_foods. This cannot be undone.',
      inputSchema: {
        keepFoodId: z.string().describe('Id of the food to keep, from list_foods'),
        duplicateFoodIds: z
          .array(z.string())
          .min(1)
          .describe('Ids of the duplicate foods to merge into it and delete'),
        addAsAlias: z
          .boolean()
          .optional()
          .describe(
            'Add each merged duplicate name as an alias on the kept food so future imports resolve to it (default true; pass false for junk parser names)',
          ),
      },
      annotations: { destructiveHint: true },
    },
    async ({ keepFoodId, duplicateFoodIds, addAsAlias }) => {
      const keep = await mealie('GET', `/foods/${encodeURIComponent(keepFoodId)}`)
      const labels = await listLabels()
      let inheritLabel: string | undefined
      const merged = []
      const candidateAliases: string[] = []
      for (const id of new Set(duplicateFoodIds)) {
        if (id === keep.id) continue
        try {
          const dup = await mealie('GET', `/foods/${encodeURIComponent(id)}`)
          const usage = await foodUsage(dup.id)
          await mealie('PUT', '/foods/merge', {
            body: { fromFood: dup.id, toFood: keep.id },
          })
          if (!inheritLabel && dup.labelId) inheritLabel = dup.labelId
          if (addAsAlias !== false && dup.name?.trim()) {
            candidateAliases.push(dup.name.trim())
          }
          merged.push({
            id: dup.id,
            name: dup.name,
            result: 'merged',
            relinkedRecipes: usage.recipeCount,
            recipes: usage.recipes.length ? usage.recipes : undefined,
            relinkedShoppingItems: usage.shoppingItemCount,
          })
        } catch (err) {
          merged.push({
            id,
            result: 'failed',
            error: String((err as Error).message ?? err),
          })
        }
      }
      let food = await mealie('GET', `/foods/${encodeURIComponent(keep.id)}`)
      const existingAliasKeys = new Set(
        [
          food.name,
          food.pluralName,
          ...(food.aliases ?? []).map((a: any) => a?.name),
        ]
          .filter(Boolean)
          .map((s: string) => s.trim().toLowerCase()),
      )
      const addedAliases: string[] = []
      const nextAliases: { name: string }[] = (food.aliases ?? [])
        .map((a: any) => (a?.name ? { name: a.name } : null))
        .filter(Boolean)
      for (const alias of candidateAliases) {
        const key = alias.toLowerCase()
        if (!existingAliasKeys.has(key)) {
          existingAliasKeys.add(key)
          nextAliases.push({ name: alias })
          addedAliases.push(alias)
        }
      }
      if ((!food.labelId && inheritLabel) || addedAliases.length) {
        food = await mealie('PUT', `/foods/${encodeURIComponent(keep.id)}`, {
          body: {
            ...food,
            labelId: food.labelId || inheritLabel || null,
            aliases: nextAliases,
          },
        })
      }
      return json({
        kept: {
          id: food.id,
          name: food.name,
          storeSection: sectionName(food, labels),
          aliases: (food.aliases ?? []).map((a: any) => a?.name).filter(Boolean),
        },
        addedAliases: addedAliases.length ? addedAliases : undefined,
        duplicates: merged,
        ingredientTextRewritten: false,
        note: "Merging only relinks: each ingredient's original text is kept as written, and its food is now the kept one.",
      })
    },
  )

  server.registerTool(
    'delete_food',
    {
      title: 'Delete food',
      description:
        'Delete a food (for example a junk name the parser made) that nothing uses any more. It refuses, and lists what still uses it, if any recipe ingredient or shopping list item is linked to it; relink those first, or use merge_foods to fold it into the right food. This cannot be undone.',
      inputSchema: {
        foodId: z.string().describe('Id of the food, from list_foods'),
      },
      annotations: { destructiveHint: true },
    },
    async ({ foodId }) => {
      const food = await mealie('GET', `/foods/${encodeURIComponent(foodId)}`)
      const usage = await foodUsage(food.id)
      if (usage.recipeCount || usage.shoppingItemCount) {
        throw new Error(
          `"${food.name}" is still used by ${usage.recipeCount} recipe(s)${usage.recipes.length ? ` (${usage.recipes.join(', ')})` : ''} and ${usage.shoppingItemCount} shopping list item(s), so it was not deleted. Relink them, or use merge_foods to fold it into the right food.`,
        )
      }
      await mealie('DELETE', `/foods/${encodeURIComponent(food.id)}`)
      return json({ deleted: { id: food.id, name: food.name } })
    },
  )

  server.registerTool(
    'delete_recipe',
    {
      title: 'Delete recipe',
      description:
        'Permanently delete a recipe, for example the old combined recipe after splitting it into a main and sides. Check the meal plan first: entries that pointed at it lose their recipe. This cannot be undone.',
      inputSchema: {
        slug: z.string().describe('Recipe slug from search_recipes'),
      },
      annotations: { destructiveHint: true },
    },
    async ({ slug }) => {
      const r = await mealie('DELETE', `/recipes/${encodeURIComponent(slug)}`)
      return json({ deleted: r?.slug ?? slug, name: r?.name })
    },
  )

  server.registerTool(
    'set_ingredient_food',
    {
      title: "Set an ingredient's food",
      description:
        "Link recipe ingredients to the food you name, without the ingredient parser. Use it when parsing keeps linking a line to the wrong food (\"crushed tomatoes\" linked to \"tomato\"). Quantity, unit and note stay as they are. Mealie writes an ingredient's text from quantity, unit, food and note, so words of the old food name that the new food lacks (\"frozen\" when \"frozen strawberries\" becomes \"strawberry\") are moved into the note; pass note to set the note yourself. Foods that don't exist yet are created; set their store section with set_food_store_section.",
      inputSchema: {
        slug: z.string(),
        changes: z
          .array(
            z.object({
              index: z
                .number()
                .int()
                .min(0)
                .describe("0-based ingredient index, as in get_recipe's ingredients"),
              food: z.string().min(1).describe('Food name or id'),
              note: z
                .string()
                .optional()
                .describe(
                  'Replaces the ingredient\'s note, e.g. "frozen" or "whole, cold". Omit to keep the note plus any words the food change would drop.',
                ),
            }),
          )
          .min(1),
      },
    },
    async ({ slug, changes }) => {
      const recipe = await mealie<any>('GET', `/recipes/${encodeURIComponent(slug)}`)
      const current: any[] = recipe.recipeIngredient ?? []
      const bad = changes.filter((c) => c.index >= current.length)
      if (bad.length) {
        throw new Error(
          `No ingredient at index ${bad.map((c) => c.index).join(', ')} (recipe has ${current.length} ingredients)`,
        )
      }
      // A plain-text line keeps all its words in the note, so adding a food
      // to it would show the food twice. Parse it first.
      const unparsed = changes.filter((c) => !current[c.index].food?.id)
      if (unparsed.length) {
        throw new Error(
          `Ingredient ${unparsed.map((c) => c.index).join(', ')} is not parsed yet; run parse_recipe_ingredients first, then set its food`,
        )
      }
      const next = [...current]
      const changed: {
        index: number
        from?: string
        to: string
        note?: string
        movedToNote?: string
      }[] = []
      const createdFoods: string[] = []
      for (const c of changes) {
        const { food, created } = await findOrCreateFood(c.food.trim())
        if (created) createdFoods.push(food.name)
        const ing = next[c.index]
        let note: string = ing.note ?? ''
        let movedToNote: string | undefined
        if (c.note !== undefined) {
          note = c.note.trim()
        } else {
          movedToNote = wordsLostWithFood(ing.food?.name, food, note) || undefined
          if (movedToNote) note = note.trim() ? `${movedToNote}, ${note.trim()}` : movedToNote
        }
        next[c.index] = {
          ...ing,
          food: { id: food.id, name: food.name },
          note,
          display: '',
        }
        changed.push({
          index: c.index,
          from: ing.food?.name,
          to: food.name,
          note: note || undefined,
          movedToNote,
        })
      }
      const saved = await mealie<any>('PATCH', `/recipes/${encodeURIComponent(slug)}`, {
        body: { recipeIngredient: next },
      })
      return json({
        changed,
        createdFoods: createdFoods.length ? createdFoods : undefined,
        recipe: await recipeWithLinks(saved),
      })
    },
  )

  server.registerTool(
    'parse_recipe_ingredients',
    {
      title: "Parse a recipe's ingredients",
      description:
        "Run Mealie's ingredient parser on a saved recipe: split each ingredient into quantity, unit and food, link it to Mealie's foods and units (creating missing ones), and save. Use it on recipes whose ingredients are plain text, so they shop and sort properly.",
      inputSchema: {
        slug: z.string(),
        parser: parserArg,
        reparseAll: z
          .boolean()
          .optional()
          .describe(
            'Also re-parse ingredients already linked to a food (default false)',
          ),
      },
    },
    async ({ slug, parser, reparseAll }) => {
      const [r, labels] = await Promise.all([
        parseRecipe(slug, { parser, onlyUnlinked: !reparseAll }),
        listLabels(),
      ])
      const unlabeledFoods = unlabeledFoodsForRecipe(r.recipe, labels)
      return json({
        parser: r.parser,
        parsed: r.parsed,
        splitLines: r.splitLines,
        createdFoods: r.createdFoods,
        createdUnits: r.createdUnits,
        rematchedFoods: r.rematchedFoods,
        lowConfidence: r.lowConfidence,
        unlabeledFoods: unlabeledFoods.length ? unlabeledFoods : undefined,
        ingredients: (r.recipe.recipeIngredient ?? []).map((i: any, index: number) => ({
          index,
          text: i.display || i.originalText || i.note,
          quantity: i.quantity,
          unit: i.unit?.name,
          food: i.food?.id ? { id: i.food.id, name: i.food.name } : undefined,
          storeSection: i.food?.id ? sectionName(i.food, labels) : undefined,
          note: i.note || undefined,
        })),
      })
    },
  )

  server.registerTool(
    'parse_ingredients',
    {
      title: 'Parse ingredient lines',
      description:
        'Preview how Mealie parses ingredient lines into quantity, unit and food. Saves nothing.',
      inputSchema: {
        lines: z.array(z.string()).min(1),
        parser: parserArg,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ lines, parser }) => {
      const pieces = splitLines(lines)
      const r = await parseLines(
        pieces.map((p) => p.text),
        parser,
      )
      return json({
        parser: r.parser,
        lines: r.lines.map((l, k) => {
          const own = l.food?.id ? ownFoodText(l, l.food) : undefined
          return {
          input: lines[pieces[k].from],
          splitAs:
            pieces[k].text !== lines[pieces[k].from]
              ? pieces[k].text
              : undefined,
          quantity: l.quantity,
          unit: l.unit?.name,
          food: own ?? l.food?.name,
          foodExists: own ? undefined : Boolean(l.food?.id),
          parserMatchedInstead: own ? l.food?.name : undefined,
          note: l.note || undefined,
          confidence: l.confidence,
        }
        }),
      })
    },
  )

  server.registerTool(
    'list_organizers',
    {
      title: 'List recipe categories, tags and tools',
      description:
        'List the recipe categories, tags and kitchen tools/equipment that exist, with how many recipes use each. Check this before tagging so you reuse existing names. ' +
        ORGANIZING_SCHEME,
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      const shape = (o: any) => ({
        name: o.name,
        slug: o.slug,
        recipes: o.recipeCount ?? undefined,
      })
      const [categories, tags, tools] = await Promise.all([
        listOrganizers('categories'),
        listOrganizers('tags'),
        listOrganizers('tools'),
      ])
      return json({
        categories: categories.map(shape),
        tags: tags.map(shape),
        tools: tools.map(shape),
      })
    },
  )

  server.registerTool(
    'mark_cooked',
    {
      title: 'Mark recipe as cooked',
      description:
        'Record that a recipe was made, like Mealie\'s "I made this" button: adds an entry to the recipe\'s timeline, updates its last-made date, and optionally sets its rating.',
      inputSchema: {
        slug: z.string().describe('Recipe slug (or id)'),
        date: date
          .optional()
          .describe('Day it was made, YYYY-MM-DD (default today)'),
        note: z
          .string()
          .optional()
          .describe('Optional comment, e.g. "Doubled the garlic"'),
        rating: ratingArg,
      },
    },
    async ({ slug, date, note, rating }) => {
      const recipe = await mealie('GET', `/recipes/${encodeURIComponent(slug)}`)
      // Noon UTC keeps the chosen day the same in every time zone.
      const timestamp = date ? `${date}T12:00:00Z` : new Date().toISOString()
      await mealie('POST', '/recipes/timeline/events', {
        body: {
          recipeId: recipe.id,
          subject: 'Made this',
          eventType: 'comment',
          eventMessage: note ?? '',
          timestamp,
        },
      })
      const previous = await lastMade(recipe.slug)
      if (!previous || new Date(previous) < new Date(timestamp)) {
        await mealie(
          'PATCH',
          `/recipes/${encodeURIComponent(recipe.slug)}/last-made`,
          { body: { timestamp } },
        )
      }
      if (rating !== undefined) {
        await mealie('PATCH', `/recipes/${encodeURIComponent(recipe.slug)}`, {
          body: { rating: rating === 0 ? null : rating },
        })
      }
      return json({
        slug: recipe.slug,
        name: recipe.name,
        madeOn: timestamp,
        lastMade: (await lastMade(recipe.slug)) ?? timestamp,
        rating: rating !== undefined ? (rating === 0 ? null : rating) : undefined,
      })
    },
  )

  server.registerTool(
    'log_recipe_change',
    {
      title: 'Log recipe update',
      description:
        'Record a short "Recipe updated" entry on a recipe\'s timeline without editing the recipe (for example after reviewing cooking notes and agreeing to keep the recipe as-is, or summarizing tweaks made across calls). Earlier cooking notes for this recipe are then marked as reviewed in list_cook_notes.',
      inputSchema: {
        slug: z.string().describe('Recipe slug (or id)'),
        summary: z
          .string()
          .min(1)
          .describe('Short summary, e.g. "Reviewed cook notes; keeping oven temp as-is"'),
      },
    },
    async ({ slug, summary }) => {
      const recipe = await mealie('GET', `/recipes/${encodeURIComponent(slug)}`)
      const timestamp = new Date().toISOString()
      await mealie('POST', '/recipes/timeline/events', {
        body: {
          recipeId: recipe.id,
          subject: RECIPE_UPDATE_SUBJECT,
          eventType: 'info',
          eventMessage: summary.trim(),
          timestamp,
        },
      })
      return json({
        slug: recipe.slug,
        name: recipe.name,
        subject: RECIPE_UPDATE_SUBJECT,
        summary: summary.trim(),
        at: timestamp,
      })
    },
  )

  server.registerTool(
    'list_cook_notes',
    {
      title: 'List cooking notes',
      description:
        'List notes taken while cooking, newest day first, grouped by recipe: the "Cook notes" the YesChef app saves from cook mode (one line per note with the time and the step it was taken at, plus optional scale or co-cooked dish context), and comments left with Mealie\'s "I made this" or mark_cooked. ' +
        'Each group reports status "pending" or "reviewed" depending on whether a newer "Recipe updated" timeline entry exists; pass onlyPending: true to skip cooks already reviewed. ' +
        'Use it when the user asks to review their cooking: read each recipe with get_recipe, say what went wrong or was hard and why, and suggest concrete fixes for next time (times, temperatures, amounts, step order, clearer wording). ' +
        'Only save changes the user agrees to, passing changeSummary on update_recipe (or calling log_recipe_change if keeping the recipe as-is) so those notes are marked reviewed; tips that are not a change to a step can go in the recipe notes. The cooking notes stay as a record either way.',
      inputSchema: {
        since: date
          .optional()
          .describe('First day, YYYY-MM-DD (default 7 days ago)'),
        until: date.optional().describe('Last day, YYYY-MM-DD (default today)'),
        slug: z
          .string()
          .optional()
          .describe('Only this recipe (slug or id)'),
        onlyPending: z
          .boolean()
          .optional()
          .describe(
            'Only return cooking notes not yet followed by a "Recipe updated" entry (default false)',
          ),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ since, until, slug, onlyPending }) => {
      const today = localDay(new Date())
      const first = since ?? localDay(new Date(Date.now() - 6 * 86_400_000))
      const last = until ?? today
      // Day boundaries in the box's time zone (TZ is set for the connector).
      const start = new Date(`${first}T00:00:00`)
      const end = new Date(`${last}T00:00:00`)
      end.setDate(end.getDate() + 1)
      const only = slug
        ? (await mealie('GET', `/recipes/${encodeURIComponent(slug)}`)).id
        : undefined

      const scanned: any[] = []
      // Newest first; stop at the first event before the range (keep newer
      // events after `until` so "Recipe updated" reviews still mark earlier cooks).
      pages: for (let page = 1; page <= 20; page++) {
        const r = await mealie('GET', '/recipes/timeline/events', {
          query: {
            page,
            perPage: 100,
            orderBy: 'timestamp',
            orderDirection: 'desc',
          },
        })
        for (const e of r.items ?? []) {
          const at = eventTime(e.timestamp)
          if (at < start) break pages
          if (only && e.recipeId !== only) continue
          scanned.push({ ...e, at })
        }
        if (page >= (r.totalPages ?? r.total_pages ?? 1)) break
      }

      const grouped = groupCookNotes(scanned, {
        start,
        end,
        onlyRecipeId: only,
        onlyPending,
        dayOf: localDay,
      })

      const recipes = new Map<string, any>()
      for (const id of new Set(grouped.map((g) => g.recipeId))) {
        try {
          const r = await mealie('GET', `/recipes/${encodeURIComponent(id)}`)
          recipes.set(id, { slug: r.slug, name: r.name })
        } catch {
          recipes.set(id, { id, name: '(recipe deleted)' })
        }
      }
      return json({
        since: first,
        until: last,
        cooked: grouped.map(({ recipeId, ...g }) => ({
          day: g.day,
          recipe: recipes.get(recipeId),
          status: g.status,
          reviewedAt: g.reviewedAt,
          notes: g.notes,
        })),
      })
    },
  )

  server.registerTool(
    'list_eaten_meals',
    {
      title: 'List eaten meals',
      description:
        "List what was actually eaten, by day, as logged with the YesChef app's \"I ate this\" button: each dish with its meal, servings eaten, and nutrition for those servings (calories in kcal, sodium and cholesterol in mg, the rest in grams), plus the day's totals. " +
        'Use this, not the meal plan or last-made dates, when the user asks what they ate, about their macros, or how eating lines up with workouts: planned or cooked does not mean eaten. ' +
        "Only logged recipes are here, so snacks, eating out and unlogged meals are missing, and a day without entries means nothing was logged, not that nothing was eaten. `incomplete` names dishes with no value for a nutrient, which that total leaves out; offer to add the recipe's nutrition with update_recipe. Nutrition uses each recipe's current values, which are often estimates. When several people log meals, each person's day is separate.",
      inputSchema: {
        since: date
          .optional()
          .describe('First day, YYYY-MM-DD (default 7 days up to the last day)'),
        until: date.optional().describe('Last day, YYYY-MM-DD (default today)'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ since, until }) => {
      const shift = (day: string, days: number) =>
        new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000)
          .toISOString()
          .slice(0, 10)
      // The phone can be a day ahead of the box's time zone, so without an end
      // date nothing is cut off at the box's "today".
      const last = until ?? shift(localDay(new Date()), 1)
      const first = since ?? shift(until ?? localDay(new Date()), -6)
      if (first > last) throw new Error('since must not be after until')

      const events: any[] = []
      for (let page = 1; ; page++) {
        const r = await mealie('GET', '/recipes/timeline/events', {
          query: {
            page,
            perPage: 100,
            orderBy: 'timestamp',
            orderDirection: 'asc',
            // A day either side: the entry's message has the day it counts for.
            queryFilter: `subject = "${EATEN_SUBJECT}" AND timestamp >= "${shift(first, -1)}" AND timestamp < "${shift(last, 2)}"`,
          },
        })
        events.push(...(r.items ?? []))
        if (page >= (r.totalPages ?? r.total_pages ?? 1)) break
      }
      const logged = events.flatMap((e) => {
        const eaten = parseEatenMessage(e.eventMessage)
        return eaten && eaten.date >= first && eaten.date <= last
          ? [{ ...eaten, recipeId: String(e.recipeId), userId: String(e.userId) }]
          : []
      })

      const people = new Map<string, string>()
      if (logged.length) {
        try {
          const r = await mealie('GET', '/groups/members', { query: { perPage: -1 } })
          for (const u of r.items ?? []) people.set(u.id, u.fullName || u.username)
        } catch {
          // Names are a nicety; ids still keep people apart.
        }
      }
      const recipes = new Map<string, any>()
      for (const id of new Set(logged.map((l) => l.recipeId))) {
        recipes.set(id, await mealie('GET', `/recipes/${encodeURIComponent(id)}`))
      }
      return json({
        since: first,
        until: until ?? localDay(new Date()),
        days: summarizeEaten(
          logged.map((l) => {
            const r = recipes.get(l.recipeId)
            return {
              date: l.date,
              meal: l.meal,
              person: people.get(l.userId) ?? l.userId,
              recipe: { slug: r.slug, name: r.name },
              servings: l.servings,
              perServing: nutritionDetail(r),
            }
          }),
        ),
      })
    },
  )

  // ---------------- Store sections ----------------
  server.registerTool(
    'list_store_sections',
    {
      title: 'List store sections',
      description:
        "List the store sections (Mealie 'labels', e.g. Produce, Dairy) that shopping lists are grouped by.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () =>
      json((await listLabels()).map((l: any) => ({ id: l.id, name: l.name }))),
  )

  server.registerTool(
    'set_food_store_section',
    {
      title: "Set foods' store sections",
      description:
        'Set which store section (aisle) one or more foods belong to, e.g. "chicken thighs" -> "Meat". Pass foods + section for one aisle, or sections ([{section, foods}, ...]) to assign multiple aisles in one call. Missing sections and foods are created. Every future shopping list item linked to a food is sorted into its section. For each food it reports whether it matched an existing food or created a new one (check created ones for accidental duplicates with list_foods) and its previous section.',
      inputSchema: {
        foods: z
          .array(z.string())
          .min(1)
          .optional()
          .describe('Food names (or ids) to put in section'),
        section: z
          .string()
          .optional()
          .describe('Store section name, e.g. "Produce"'),
        sections: z
          .array(storeSectionAssignmentSchema)
          .min(1)
          .optional()
          .describe(
            'Batch multiple aisles in one call instead of foods + section, e.g. [{"section": "Produce", "foods": ["green cabbage"]}, {"section": "International", "foods": ["lo mein noodles"]}]',
          ),
      },
    },
    async ({ foods, section, sections }) => {
      if (sections?.length) {
        if (foods?.length || section) {
          throw new Error(
            'Give either sections or foods + section, not both.',
          )
        }
      } else if (!foods?.length || !section?.trim()) {
        throw new Error(
          'Give foods and section, or sections to assign multiple aisles at once.',
        )
      }
      const groups: StoreSectionAssignment[] = sections?.length
        ? sections
        : [{ section: section!, foods: foods! }]
      const labels = await listLabels()
      const groupResults = []
      for (const g of groups) {
        const { label, created } = await findOrCreateLabel(g.section)
        const results = []
        for (const f of g.foods) {
          const { food, created: foodCreated } = await findOrCreateFood(f)
          const previousSection = sectionName(food, labels)
          await mealie('PUT', `/foods/${food.id}`, {
            body: { ...food, labelId: label.id },
          })
          results.push({
            requested: f,
            id: food.id,
            name: food.name,
            result: foodCreated ? 'created' : 'matched',
            previousSection,
          })
        }
        groupResults.push({
          section: label.name,
          sectionCreated: created,
          foods: results,
        })
      }
      return json(
        sections?.length ? { sections: groupResults } : groupResults[0],
      )
    },
  )

  server.registerTool(
    'set_food_on_hand',
    {
      title: 'Mark foods on hand (pantry staples)',
      description:
        'Mark one or more foods as On Hand (pantry staples like "water", "kosher salt", "black pepper") for this household in Mealie, or clear the flag. Mealie automatically skips On Hand foods whenever add_recipe_to_shopping_list or add_meal_plan_to_shopping_list runs. Missing foods are created; for each food it reports whether it matched an existing food or created a new one.',
      inputSchema: {
        foods: z
          .array(z.string())
          .min(1)
          .describe('Food names (or ids), e.g. ["water", "kosher salt"]'),
        onHand: z
          .boolean()
          .optional()
          .describe(
            'True (default) to mark as on hand / skip on shopping lists; false to clear',
          ),
      },
    },
    async ({ foods, onHand }) => {
      const flag = onHand ?? true
      const householdSlug = await currentHouseholdSlug()
      const results = []
      for (const f of foods) {
        const { food, created: foodCreated } = await findOrCreateFood(f)
        const previousOnHand = isFoodOnHand(food, householdSlug)
        const nextHouseholds = withHouseholdOnHand(
          food.householdsWithIngredientFood,
          householdSlug,
          flag,
        )
        await mealie('PUT', `/foods/${food.id}`, {
          body: { ...food, householdsWithIngredientFood: nextHouseholds },
        })
        results.push({
          requested: f,
          id: food.id,
          name: food.name,
          result: foodCreated ? 'created' : 'matched',
          previousOnHand,
        })
      }
      return json({
        onHand: flag,
        foods: results,
      })
    },
  )

  server.registerTool(
    'update_food',
    {
      title: 'Update food',
      description:
        'Rename a Mealie food, set its pluralName, add or remove aliases (so future imports match synonyms like "scallions" -> "green onion"), set its store section, or toggle Mealie\'s household On Hand flag (pantry staples skipped on shopping lists).',
      inputSchema: {
        foodId: z.string().describe('Food id, from list_foods or get_recipe'),
        name: z.string().optional().describe('New canonical food name'),
        pluralName: z.string().optional().describe('Plural form, e.g. "yellow onions"'),
        addAliases: z
          .array(z.string())
          .optional()
          .describe('Synonym names to add as aliases on this food'),
        removeAliases: z
          .array(z.string())
          .optional()
          .describe('Alias names to remove'),
        section: z
          .string()
          .optional()
          .describe('Store section name, e.g. "Produce" (created if missing)'),
        onHand: z
          .boolean()
          .optional()
          .describe(
            'Mark as On Hand (pantry staple) for this household so shopping lists skip it automatically',
          ),
      },
    },
    async ({
      foodId,
      name,
      pluralName,
      addAliases,
      removeAliases,
      section,
      onHand,
    }) => {
      const [food, householdSlug] = await Promise.all([
        mealie('GET', `/foods/${encodeURIComponent(foodId)}`),
        currentHouseholdSlug(),
      ])
      const body: Record<string, unknown> = { ...food }
      if (name !== undefined) body.name = name.trim()
      if (pluralName !== undefined) body.pluralName = pluralName.trim()
      if (section !== undefined) {
        const { label } = await findOrCreateLabel(section)
        body.labelId = label.id
      }
      if (onHand !== undefined) {
        body.householdsWithIngredientFood = withHouseholdOnHand(
          food.householdsWithIngredientFood,
          householdSlug,
          onHand,
        )
      }
      if (addAliases?.length || removeAliases?.length) {
        const drop = new Set(
          (removeAliases ?? []).map((a) => a.trim().toLowerCase()),
        )
        const aliases: { name: string }[] = (food.aliases ?? [])
          .filter(
            (a: any) => a?.name && !drop.has(String(a.name).trim().toLowerCase()),
          )
          .map((a: any) => ({ name: String(a.name).trim() }))
        const seen = new Set(aliases.map((a) => a.name.toLowerCase()))
        for (const a of addAliases ?? []) {
          const trimmed = a.trim()
          if (trimmed && !seen.has(trimmed.toLowerCase())) {
            seen.add(trimmed.toLowerCase())
            aliases.push({ name: trimmed })
          }
        }
        body.aliases = aliases
      }
      const saved = await mealie('PUT', `/foods/${encodeURIComponent(food.id)}`, {
        body,
      })
      const labels = await listLabels()
      return json({
        id: saved.id,
        name: saved.name,
        pluralName: saved.pluralName || undefined,
        storeSection: sectionName(saved, labels),
        onHand: isFoodOnHand(saved, householdSlug),
        aliases: (saved.aliases ?? []).map((a: any) => a?.name).filter(Boolean),
      })
    },
  )

  server.registerTool(
    'find_duplicate_foods',
    {
      title: 'Find duplicate foods',
      description:
        'Scan Mealie\'s food catalog and group likely duplicates (plurals, hyphens/punctuation, or qualifier variants like "butter" vs "unsalted butter") so you can clean them up with merge_foods without paging through every food.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      const [r, labels] = await Promise.all([
        mealie('GET', '/foods', { query: { perPage: -1 } }),
        listLabels(),
      ])
      const groups = findDuplicateFoodGroups(r.items ?? [])
      return json({
        totalFoods: (r.items ?? []).length,
        duplicateGroups: groups.map((g) => ({
          key: g.key,
          reason: g.reason,
          foods: g.foods.map((f: any) => ({
            id: f.id,
            name: f.name,
            pluralName: f.pluralName || undefined,
            storeSection: sectionName(f, labels),
            aliases:
              (f.aliases ?? []).map((a: any) => a?.name).filter(Boolean).length
                ? (f.aliases ?? []).map((a: any) => a?.name).filter(Boolean)
                : undefined,
          })),
        })),
      })
    },
  )

  server.registerTool(
    'list_foods',
    {
      title: 'List foods',
      description:
        "List Mealie's foods (the things ingredients and shopping items link to) with each one's id, store section, aliases, and whether it is marked On Hand for this household. Use search to find a food, unlabeledOnly to find foods missing a store section (aisle), onHandOnly to list pantry staples, or unusedOnly to find orphan foods nothing uses.",
      inputSchema: {
        search: z
          .string()
          .optional()
          .describe('Text to match in food names'),
        unlabeledOnly: z
          .boolean()
          .optional()
          .describe('Only return foods with no store section (aisle) yet'),
        onHandOnly: z
          .boolean()
          .optional()
          .describe(
            'Only return foods marked On Hand (pantry staples) for this household',
          ),
        unusedOnly: z
          .boolean()
          .optional()
          .describe(
            'Only return foods linked to 0 recipes and 0 shopping list items (implies includeUsage)',
          ),
        page: z.number().int().min(1).optional().describe('Page, from 1'),
        perPage: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .describe('Foods per page (default 100)'),
        includeUsage: z
          .boolean()
          .optional()
          .describe(
            'Also count the recipes and shopping list items linked to each food (slower; use with search or a small perPage)',
          ),
      },
      annotations: { readOnlyHint: true },
    },
    async ({
      search,
      unlabeledOnly,
      onHandOnly,
      unusedOnly,
      page,
      perPage,
      includeUsage,
    }) => {
      const wantUsage = Boolean(includeUsage || unusedOnly)
      const clientFilter = Boolean(unlabeledOnly || onHandOnly || unusedOnly)
      const [r, labels, householdSlug] = await Promise.all([
        mealie('GET', '/foods', {
          query: {
            search,
            page: clientFilter ? 1 : (page ?? 1),
            perPage: clientFilter ? -1 : (perPage ?? 100),
            orderBy: 'name',
            orderDirection: 'asc',
          },
        }),
        listLabels(),
        currentHouseholdSlug(),
      ])
      let candidates: any[] = r.items ?? []
      if (unlabeledOnly) {
        candidates = candidates.filter((f) => !sectionName(f, labels))
      }
      if (onHandOnly) {
        candidates = candidates.filter((f) => isFoodOnHand(f, householdSlug))
      }
      const items = wantUsage ? await shoppingItems() : undefined
      const enriched = []
      for (const f of candidates) {
        const usage = wantUsage ? await foodUsage(f.id, items) : undefined
        if (unusedOnly && ((usage?.recipeCount ?? 0) > 0 || (usage?.shoppingItemCount ?? 0) > 0)) {
          continue
        }
        const aliases = (f.aliases ?? []).map((a: any) => a?.name).filter(Boolean)
        enriched.push({
          id: f.id,
          name: f.name,
          pluralName: f.pluralName || undefined,
          aliases: aliases.length ? aliases : undefined,
          storeSection: sectionName(f, labels),
          onHand: isFoodOnHand(f, householdSlug) ? true : undefined,
          recipeCount: usage?.recipeCount,
          shoppingItemCount: usage?.shoppingItemCount,
        })
      }
      if (!clientFilter) {
        return json({
          page: r.page ?? page ?? 1,
          totalPages: r.total_pages ?? undefined,
          total: r.total ?? undefined,
          foods: enriched,
        })
      }
      const size = perPage ?? 100
      const p = page ?? 1
      const total = enriched.length
      return json({
        page: p,
        totalPages: Math.max(1, Math.ceil(total / size)),
        total,
        foods: enriched.slice((p - 1) * size, p * size),
      })
    },
  )

  // ---------------- Meal plans ----------------
  server.registerTool(
    'list_meal_plan',
    {
      title: 'List meal plan',
      description: 'List planned meals between two dates (inclusive).',
      inputSchema: { startDate: date, endDate: date },
      annotations: { readOnlyHint: true },
    },
    async ({ startDate, endDate }) => {
      const r = await mealie('GET', '/households/mealplans', {
        query: {
          start_date: startDate,
          end_date: endDate,
          perPage: -1,
          orderBy: 'date',
          orderDirection: 'asc',
        },
      })
      return json(
        (r.items ?? []).map((e: any) => ({
          id: e.id,
          date: e.date,
          entryType: e.entryType,
          title: e.title || undefined,
          text: e.text || undefined,
          recipe: e.recipe
            ? {
                id: e.recipe.id,
                slug: e.recipe.slug,
                name: e.recipe.name,
                prepTime: e.recipe.prepTime || undefined,
                cookTime: e.recipe.performTime || e.recipe.cookTime || undefined,
                totalTime: e.recipe.totalTime || undefined,
                hasTimes: Boolean(
                  e.recipe.totalTime ||
                    e.recipe.prepTime ||
                    e.recipe.performTime ||
                    e.recipe.cookTime,
                ),
              }
            : undefined,
        })),
      )
    },
  )

  server.registerTool(
    'add_meal_plan_entry',
    {
      title: 'Add to meal plan',
      description:
        'Plan a recipe on a date. Give recipeId (from search_recipes) for a saved recipe, or a title for a free-text entry like "Leftovers". Add one entry per dish: a main and its sides each get their own entry with the same date and entryType. ' +
        MEAL_GUIDANCE,
      inputSchema: {
        date,
        entryType,
        recipeId: z.string().optional(),
        title: z.string().optional(),
        text: z.string().optional().describe('Optional note'),
      },
    },
    async ({ date, entryType, recipeId, title, text }) => {
      if (!recipeId && !title) throw new Error('Give either recipeId or title')
      const e = await mealie('POST', '/households/mealplans', {
        body: {
          date,
          entryType,
          recipeId: recipeId ?? null,
          title: title ?? '',
          text: text ?? '',
        },
      })
      return json({
        id: e.id,
        date: e.date,
        entryType: e.entryType,
        recipe: e.recipe?.name,
        recipeHasTimes: e.recipe
          ? Boolean(
              e.recipe.totalTime ||
                e.recipe.prepTime ||
                e.recipe.performTime ||
                e.recipe.cookTime,
            )
          : undefined,
        title: e.title,
      })
    },
  )

  server.registerTool(
    'remove_meal_plan_entry',
    {
      title: 'Remove from meal plan',
      description: 'Delete one meal plan entry by id (from list_meal_plan).',
      inputSchema: { id: z.string() },
      annotations: { destructiveHint: true },
    },
    async ({ id }) => {
      await mealie('DELETE', `/households/mealplans/${encodeURIComponent(id)}`)
      return json({ removed: id })
    },
  )

  // ---------------- Shopping lists ----------------
  server.registerTool(
    'list_shopping_lists',
    {
      title: 'List shopping lists',
      description: 'List shopping lists (id and name).',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      const r = await mealie('GET', '/households/shopping/lists', {
        query: { perPage: -1 },
      })
      return json((r.items ?? []).map((l: any) => ({ id: l.id, name: l.name })))
    },
  )

  server.registerTool(
    'get_shopping_list',
    {
      title: 'Get shopping list',
      description:
        'Get the items on one shopping list, sorted by store section. Items without a section come last. Returns every item, checked-off ones included (each has `checked`), unless includeChecked is false.',
      inputSchema: {
        listId: z.string(),
        includeChecked: z
          .boolean()
          .optional()
          .describe('Include checked-off items (default true)'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ listId, includeChecked }) => {
      const l = await mealie(
        'GET',
        `/households/shopping/lists/${encodeURIComponent(listId)}`,
      )
      const recipeNames = new Map<string, string>()
      for (const ref of l.recipeReferences ?? []) {
        if (ref?.recipeId && ref?.recipe?.name) {
          recipeNames.set(ref.recipeId, ref.recipe.name)
        }
      }
      const sectionOrder = (l.labelSettings ?? [])
        .slice()
        .sort((a: any, b: any) => (a.position ?? 0) - (b.position ?? 0))
        .map((s: any) => s.label?.name)
        .filter(Boolean)
      const orderIndex = new Map<string, number>(
        sectionOrder.map((name: string, idx: number) => [name, idx]),
      )
      const all = l.listItems ?? []
      const checkedCount = all.filter((i: any) => i.checked).length
      const items = all
        .filter((i: any) => includeChecked !== false || !i.checked)
        .map((i: any) => itemSummary(i, recipeNames))
        .sort((a: any, b: any) => {
          const oa = a.storeSection ? (orderIndex.get(a.storeSection) ?? 9999) : 10000
          const ob = b.storeSection ? (orderIndex.get(b.storeSection) ?? 9999) : 10000
          if (oa !== ob) return oa - ob
          return (
            (a.storeSection ?? '\uffff').localeCompare(b.storeSection ?? '\uffff') ||
            a.item.localeCompare(b.item)
          )
        })
      return json({
        id: l.id,
        name: l.name,
        sectionOrder: sectionOrder.length ? sectionOrder : undefined,
        totalItems: all.length,
        checkedItems: checkedCount,
        items,
      })
    },
  )

  server.registerTool(
    'create_shopping_list',
    {
      title: 'Create shopping list',
      description: 'Create a new, empty shopping list.',
      inputSchema: { name: z.string() },
    },
    async ({ name }) => {
      const l = await mealie('POST', '/households/shopping/lists', {
        body: { name },
      })
      return json({ id: l.id, name: l.name })
    },
  )

  server.registerTool(
    'add_shopping_list_items',
    {
      title: 'Add items to shopping list',
      description:
        'Add items to a shopping list. By default, matches each line against existing Mealie foods (without creating new foods) so items automatically land in the right store section (aisle); you can also pass an explicit section per item.',
      inputSchema: {
        listId: z.string(),
        items: z
          .array(
            z.object({
              item: z.string().describe('e.g. "2 lb chicken thighs"'),
              quantity: z.number().optional(),
              section: z
                .string()
                .optional()
                .describe('Optional store section override, e.g. "Produce"'),
            }),
          )
          .min(1),
        parse: z
          .boolean()
          .optional()
          .describe(
            'Match lines to existing Mealie foods for aisle sorting (default true)',
          ),
      },
    },
    async ({ listId, items, parse }) => {
      let parsedLines: any[] | undefined
      let catalogFoods: any[] = []
      if (parse !== false) {
        try {
          const [p, f] = await Promise.all([
            parseLines(items.map((i) => i.item)),
            mealie('GET', '/foods', { query: { perPage: -1 } }),
          ])
          parsedLines = p.lines
          catalogFoods = f.items ?? []
        } catch {
          // Fall back to plain free-text items if parsing fails.
        }
      }
      const labelCache = new Map<string, string>()
      const body = []
      for (let idx = 0; idx < items.length; idx++) {
        const i = items[idx]
        const p = parsedLines?.[idx]
        let matchedFood: any
        if (p?.food?.id) {
          const full = catalogFoods.find((f) => f.id === p.food.id) ?? p.food
          if (isGoodFoodMatch(i.item, full, p.note, p.unit)) {
            matchedFood = full
          }
        }
        if (!matchedFood && catalogFoods.length) {
          const core = extractCoreFood(i.item, p?.note, p?.unit) ?? i.item
          matchedFood = findFoodInList(core, catalogFoods)
        }
        let labelId: string | undefined =
          matchedFood?.labelId ?? matchedFood?.label?.id ?? undefined
        if (i.section?.trim()) {
          const key = normalizeFoodKey(i.section) || i.section.trim().toLowerCase()
          if (!labelCache.has(key)) {
            const { label } = await findOrCreateLabel(i.section)
            labelCache.set(key, label.id)
          }
          labelId = labelCache.get(key)
        }
        if (matchedFood) {
          body.push({
            shoppingListId: listId,
            foodId: matchedFood.id,
            unitId: p?.unit?.id ?? undefined,
            quantity: i.quantity ?? (p?.quantity > 0 ? p.quantity : 1),
            note: p?.note ?? '',
            labelId,
            isFood: true,
          })
        } else {
          body.push({
            shoppingListId: listId,
            note: i.item,
            quantity: i.quantity ?? 1,
            labelId,
          })
        }
      }
      const r = await mealie('POST', '/households/shopping/items/create-bulk', {
        body,
      })
      return json({
        created: (r.createdItems ?? []).map((i: any) => itemSummary(i)),
        updated: (r.updatedItems ?? []).map((i: any) => itemSummary(i)),
      })
    },
  )

  server.registerTool(
    'add_recipe_to_shopping_list',
    {
      title: "Add a recipe's ingredients to shopping list",
      description:
        'Add all ingredients of a recipe to a shopping list. Mealie merges duplicates with items already on the list and automatically skips foods marked On Hand (via set_food_on_hand or update_food). Pass skipFoods to omit additional foods (such as "water") for this call.',
      inputSchema: {
        listId: z.string(),
        recipeId: z
          .string()
          .describe('Recipe id (not slug) from search_recipes'),
        scale: z
          .number()
          .positive()
          .optional()
          .describe('Multiply quantities, e.g. 2 for a double batch'),
        skipFoods: skipFoodsArg,
      },
    },
    async ({ listId, recipeId, scale, skipFoods }) => {
      let bodyEntry: Record<string, unknown> = {
        recipeId,
        recipeIncrementQuantity: scale ?? 1,
      }
      let skippedIngredients:
        | { text: string; food?: string; reason: 'onHand' | 'skipFoods' }[]
        | undefined
      if (skipFoods?.length) {
        const [householdSlug, recipe] = await Promise.all([
          currentHouseholdSlug(),
          mealie<any>('GET', `/recipes/${encodeURIComponent(recipeId)}`),
        ])
        const { kept, skipped } = filterRecipeIngredientsForShopping(
          recipe.recipeIngredient ?? [],
          { skipFoods, householdSlug },
        )
        bodyEntry = { ...bodyEntry, recipeIngredients: kept }
        if (skipped.length) skippedIngredients = skipped
      }
      const l = await mealie(
        'POST',
        `/households/shopping/lists/${encodeURIComponent(listId)}/recipe`,
        {
          body: [bodyEntry],
        },
      )
      return json({
        id: l.id,
        name: l.name,
        skippedIngredients,
        items: (l.listItems ?? [])
          .filter((i: any) => !i.checked)
          .map((i: any) => itemSummary(i)),
      })
    },
  )

  server.registerTool(
    'add_meal_plan_to_shopping_list',
    {
      title: 'Add a meal plan to shopping list',
      description:
        'Add the ingredients of every recipe planned between two dates (inclusive) to a shopping list, in one call. Mealie merges duplicates and automatically skips foods marked On Hand (via set_food_on_hand or update_food). Pass skipFoods to omit additional foods (such as "water") for this call. Free-text meal plan entries without a recipe are skipped and listed. To rebuild a list for the week, run clear_shopping_list first.',
      inputSchema: {
        listId: z.string(),
        startDate: date,
        endDate: date,
        skipFoods: skipFoodsArg,
      },
    },
    async ({ listId, startDate, endDate, skipFoods }) => {
      const plan = await mealie('GET', '/households/mealplans', {
        query: {
          start_date: startDate,
          end_date: endDate,
          perPage: -1,
          orderBy: 'date',
          orderDirection: 'asc',
        },
      })
      const entries = plan.items ?? []
      const withRecipe = entries.filter((e: any) => e.recipe?.id || e.recipeId)
      const skipped = entries
        .filter((e: any) => !(e.recipe?.id || e.recipeId))
        .map(
          (e: any) =>
            `${e.date} ${e.entryType}: ${e.title || e.text || '(no title)'}`,
        )
      if (!withRecipe.length) {
        return json({
          addedRecipes: [],
          skipped,
          note: 'No planned recipes in that range.',
        })
      }
      let requestBody: Record<string, unknown>[]
      let skippedIngredients:
        | {
            recipe: string
            text: string
            food?: string
            reason: 'onHand' | 'skipFoods'
          }[]
        | undefined
      if (skipFoods?.length) {
        const uniqueIds: string[] = [
          ...new Set<string>(
            withRecipe.map((e: any) => String(e.recipe?.id ?? e.recipeId)),
          ),
        ]
        const [householdSlug, loadedRecipes] = await Promise.all([
          currentHouseholdSlug(),
          Promise.all(
            uniqueIds.map((id) =>
              mealie<any>('GET', `/recipes/${encodeURIComponent(id)}`),
            ),
          ),
        ])
        const byId = new Map<string, any>(
          loadedRecipes.map((r) => [String(r.id), r]),
        )
        const allSkipped: {
          recipe: string
          text: string
          food?: string
          reason: 'onHand' | 'skipFoods'
        }[] = []
        requestBody = withRecipe.map((e: any) => {
          const rid = String(e.recipe?.id ?? e.recipeId)
          const r = byId.get(rid)
          const { kept, skipped: s } = filterRecipeIngredientsForShopping(
            r?.recipeIngredient ?? [],
            { skipFoods, householdSlug },
          )
          const recipeName = r?.name ?? e.recipe?.name ?? rid
          for (const item of s) allSkipped.push({ recipe: recipeName, ...item })
          return {
            recipeId: rid,
            recipeIncrementQuantity: 1,
            recipeIngredients: kept,
          }
        })
        if (allSkipped.length) skippedIngredients = allSkipped
      } else {
        requestBody = withRecipe.map((e: any) => ({
          recipeId: e.recipe?.id ?? e.recipeId,
          recipeIncrementQuantity: 1,
        }))
      }
      const l = await mealie(
        'POST',
        `/households/shopping/lists/${encodeURIComponent(listId)}/recipe`,
        {
          body: requestBody,
        },
      )
      return json({
        list: { id: l.id, name: l.name },
        addedRecipes: withRecipe.map(
          (e: any) =>
            `${e.date} ${e.entryType}: ${e.recipe?.name ?? e.recipeId}`,
        ),
        skipped,
        skippedIngredients,
        items: (l.listItems ?? [])
          .filter((i: any) => !i.checked)
          .map((i: any) => itemSummary(i)),
      })
    },
  )

  server.registerTool(
    'clear_shopping_list',
    {
      title: 'Clear shopping list',
      description:
        'Remove items from one shopping list in a single call: every item, or only the checked-off ones. The list itself and other lists are untouched.',
      inputSchema: {
        listId: z.string(),
        onlyChecked: z
          .boolean()
          .optional()
          .describe(
            'Only remove checked-off items (default false: remove everything)',
          ),
      },
      annotations: { destructiveHint: true },
    },
    async ({ listId, onlyChecked }) => {
      const l = await mealie(
        'GET',
        `/households/shopping/lists/${encodeURIComponent(listId)}`,
      )
      const ids = (l.listItems ?? [])
        .filter((i: any) => !onlyChecked || i.checked)
        .map((i: any) => i.id)
      for (let k = 0; k < ids.length; k += 50) {
        await mealie('DELETE', '/households/shopping/items', {
          query: { ids: ids.slice(k, k + 50) },
        })
      }
      return json({ list: { id: l.id, name: l.name }, removed: ids.length })
    },
  )

  server.registerTool(
    'set_shopping_item_checked',
    {
      title: 'Check off shopping item',
      description: 'Mark a shopping list item as bought (checked) or not.',
      inputSchema: { itemId: z.string(), checked: z.boolean() },
    },
    async ({ itemId, checked }) => {
      const item = await mealie(
        'GET',
        `/households/shopping/items/${encodeURIComponent(itemId)}`,
      )
      await mealie(
        'PUT',
        `/households/shopping/items/${encodeURIComponent(itemId)}`,
        {
          body: { ...item, checked },
        },
      )
      return json({ id: itemId, checked })
    },
  )

  server.registerTool(
    'set_shopping_item_store_section',
    {
      title: "Set a shopping item's store section",
      description:
        'Move one shopping list item into a store section. To make it stick for future lists, also use set_food_store_section on its food.',
      inputSchema: {
        itemId: z.string(),
        section: z.string().describe('Store section name, e.g. "Bakery"'),
      },
    },
    async ({ itemId, section }) => {
      const { label } = await findOrCreateLabel(section)
      const item = await mealie(
        'GET',
        `/households/shopping/items/${encodeURIComponent(itemId)}`,
      )
      await mealie(
        'PUT',
        `/households/shopping/items/${encodeURIComponent(itemId)}`,
        {
          body: { ...item, labelId: label.id },
        },
      )
      return json({ id: itemId, section: label.name, food: item.food?.name })
    },
  )

  server.registerTool(
    'remove_shopping_item',
    {
      title: 'Remove shopping item',
      description: 'Delete an item from its shopping list.',
      inputSchema: { itemId: z.string() },
      annotations: { destructiveHint: true },
    },
    async ({ itemId }) => {
      await mealie(
        'DELETE',
        `/households/shopping/items/${encodeURIComponent(itemId)}`,
      )
      return json({ removed: itemId })
    },
  )
}
