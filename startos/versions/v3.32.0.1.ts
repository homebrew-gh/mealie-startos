import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'

export const v3_32_0_1 = VersionInfo.of({
  version: '3.32.0:1',
  releaseNotes: {
    en_US:
      'AI connector fixes: add_meal_plan_to_shopping_list, add_recipe_to_shopping_list and add_shopping_list_items no longer fail with "recipeNames?.get is not a function" after the items are added. Ingredient parsing no longer creates foods like "butter divided" when a prep word such as divided, melted or chopped follows the food without a comma; the word is kept as the ingredient note instead.',
  },
  migrations: {
    up: async ({ effects }) => {},
    down: IMPOSSIBLE,
  },
})
