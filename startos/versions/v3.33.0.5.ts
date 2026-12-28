import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'

export const v3_33_0_5 = VersionInfo.of({
  version: '3.33.0:5',
  releaseNotes: {
    en_US:
      'AI connector: alternatives such as "fresh or frozen" stay in an ingredient\'s note, and update_recipe no longer skips an ingredient line you send again after the saved ingredient changed.',
  },
  migrations: {
    up: async ({ effects }) => {},
    down: IMPOSSIBLE,
  },
})
