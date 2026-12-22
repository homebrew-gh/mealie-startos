import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'

export const v3_33_0_3 = VersionInfo.of({
  version: '3.33.0:3',
  releaseNotes: {
    en_US:
      'AI connector: "crushed tomatoes" and similar canned products no longer link to the fresh food; new set_ingredient_food tool links an ingredient to a food directly.',
  },
  migrations: {
    up: async ({ effects }) => {},
    down: IMPOSSIBLE,
  },
})
