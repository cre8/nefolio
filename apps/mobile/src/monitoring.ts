import * as Sentry from '@sentry/react-native'
import { isMistake, MONITORING_OPTIONS } from '@wallet/monitoring'
import Constants from 'expo-constants'

const { sentryDsn, commit } = Constants.expoConfig?.extra ?? {}

// Both `index.ts` and `dc-api/index.tsx` import this first, as each runs in a process of its own. `app.config.ts` also starts
// the native part, which reports crashes from before this runs
if (sentryDsn) {
  Sentry.init({
    ...MONITORING_OPTIONS,
    dsn: sentryDsn,
    initialScope: { tags: { part: 'android', ...(commit ? { commit } : {}) } },
  })
}

export const reportError = (error: unknown): void => {
  Sentry.captureException(error)
}

/** For the errors that TanStack Query catches. */
export function reportMistake(error: unknown): void {
  if (isMistake(error)) reportError(error)
}
