import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'

export const v3_32_0_0 = VersionInfo.of({
  version: '3.32.0:0',
  releaseNotes: {
    en_US:
      'Updates Mealie to v3.32.0. See https://github.com/mealie-recipes/mealie/releases/tag/v3.32.0 for what changed.',
  },
  migrations: {
    up: async ({ effects }) => {},
    down: IMPOSSIBLE,
  },
})
