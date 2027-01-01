import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'

export const v3_33_0_7 = VersionInfo.of({
  version: '3.33.0:7',
  releaseNotes: {
    en_US:
      'AI connector: allow loopback HTTP OAuth redirects (127.0.0.1 and localhost) in the approval page CSP so local MCP clients like Hermes can complete browser sign-in in Chromium.',
  },
  migrations: {
    up: async ({ effects }) => {},
    down: IMPOSSIBLE,
  },
})
