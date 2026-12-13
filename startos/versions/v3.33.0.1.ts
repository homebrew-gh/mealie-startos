import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'

export const v3_33_0_1 = VersionInfo.of({
  version: '3.33.0:1',
  releaseNotes: {
    en_US:
      'AI connector: get_shopping_list now returns checked-off items too (with a checked flag and totals), so a list that has all been ticked off no longer looks empty.',
  },
  migrations: {
    up: async ({ effects }) => {},
    down: IMPOSSIBLE,
  },
})
