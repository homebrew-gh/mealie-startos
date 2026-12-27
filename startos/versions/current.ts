import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'

export const current = VersionInfo.of({
  version: '3.33.0:5',
  releaseNotes: {
    en_US:
      'AI connector: new list_eaten_meals tool, so an assistant can read the meals logged with "I ate this" in the YesChef app, with calories and macros for the servings eaten.',
  },
  migrations: {
    up: async ({ effects }) => {},
    down: IMPOSSIBLE,
  },
})
