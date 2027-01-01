import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'

export const current = VersionInfo.of({
  version: '3.33.0:8',
  releaseNotes: {
    en_US:
      'AI connector: inline storeSections on create_recipe/update_recipe and multi-aisle batching on set_food_store_section; new set_food_on_hand tool, onHand support on update_food/list_foods, and per-call skipFoods on shopping list recipe adds; fail-fast validation for out-of-range step ingredient indexes.',
  },
  migrations: {
    up: async ({ effects }) => {},
    down: IMPOSSIBLE,
  },
})
