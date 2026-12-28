/**
 * Eaten meals, as the YesChef app logs them: one recipe timeline entry per dish,
 * with this subject and a message such as "1.5 servings for dinner on 2026-12-27".
 * The message carries the day because an entry's timestamp can fall on another day
 * in the box's time zone. Keep in step with data/EatenLog.kt in YesChef.
 */
export const EATEN_SUBJECT = 'Ate this'

const EATEN_MESSAGE =
  /^\s*(\d+(?:\.\d+)?) servings? for ([a-z]+) on (\d{4}-\d{2}-\d{2})\b/i

export function parseEatenMessage(
  message: string | null | undefined,
): { servings: number; meal: string; date: string } | undefined {
  const m = EATEN_MESSAGE.exec(message ?? '')
  if (!m) return undefined
  const servings = Number(m[1])
  if (!(servings > 0)) return undefined
  return { servings, meal: m[2].toLowerCase(), date: m[3] }
}

export type EatenDish = {
  date: string
  meal: string
  /** Who logged it, when known. */
  person?: string
  recipe: { slug?: string; name: string }
  servings: number
  /** The recipe's nutrition for one serving, if it has any. */
  perServing?: Record<string, number>
}

const MEAL_ORDER = ['breakfast', 'lunch', 'dinner', 'side', 'snack', 'drink', 'dessert']
const mealRank = (meal: string) => {
  const i = MEAL_ORDER.indexOf(meal)
  return i < 0 ? MEAL_ORDER.length : i
}
const round = (n: number) => Math.round(n * 10) / 10

/**
 * Groups eaten dishes by day and person, oldest day first, with nutrition for the
 * servings eaten and the day's totals. A total only covers the dishes that have
 * that value, so `incomplete` names the dishes missing from each one.
 */
export function summarizeEaten(dishes: EatenDish[]) {
  const days = new Map<string, EatenDish[]>()
  for (const d of dishes) {
    const key = `${d.date} ${d.person ?? ''}`
    days.set(key, [...(days.get(key) ?? []), d])
  }
  return [...days.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, day]) => {
      const totals: Record<string, number> = {}
      for (const d of day) {
        for (const [k, v] of Object.entries(d.perServing ?? {})) {
          totals[k] = (totals[k] ?? 0) + v * d.servings
        }
      }
      const incomplete: Record<string, string[]> = {}
      for (const k of new Set(['calories', 'protein', 'carbs', 'fat', ...Object.keys(totals)])) {
        const missing = day.filter((d) => d.perServing?.[k] === undefined)
        if (missing.length) incomplete[k] = [...new Set(missing.map((d) => d.recipe.name))]
      }
      return {
        date: day[0].date,
        person: day[0].person,
        eaten: [...day]
          .sort((a, b) => mealRank(a.meal) - mealRank(b.meal))
          .map((d) => ({
            meal: d.meal,
            recipe: d.recipe,
            servings: d.servings,
            nutrition: d.perServing
              ? Object.fromEntries(
                  Object.entries(d.perServing).map(([k, v]) => [k, round(v * d.servings)]),
                )
              : undefined,
          })),
        totals: Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, round(v)])),
        incomplete: Object.keys(incomplete).length ? incomplete : undefined,
      }
    })
}
