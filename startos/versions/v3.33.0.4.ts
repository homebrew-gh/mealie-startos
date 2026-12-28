import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'

export const v3_33_0_4 = VersionInfo.of({
  version: '3.33.0:4',
  releaseNotes: {
    en_US:
      'AI connector: set_ingredient_food no longer drops words like "frozen" or "whole" from an ingredient; they move into its note, and a note can be set directly.',
  },
  migrations: {
    up: async ({ effects }) => {},
    down: IMPOSSIBLE,
  },
})
