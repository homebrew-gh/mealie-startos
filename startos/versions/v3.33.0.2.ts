import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'

export const v3_33_0_2 = VersionInfo.of({
  version: '3.33.0:2',
  releaseNotes: {
    en_US:
      'Updated mcp with error fixes',
  },
  migrations: {
    up: async ({ effects }) => {},
    down: IMPOSSIBLE,
  },
})
