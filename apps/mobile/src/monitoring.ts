import * as Sentry from '@sentry/react-native'
import { isMistake, MONITORING_OPTIONS } from '@wallet/monitoring'
import Constants from 'expo-constants'
import { type TurboModule, TurboModuleRegistry } from 'react-native'
import { BUILD_WALLET_URL, WALLET_URL } from './server.ts'

const { sentryDsn, commit } = Constants.expoConfig?.extra ?? {}

// Both `index.ts` and `dc-api/index.tsx` import this first, as each runs in a process of its own. `app.config.ts` also starts
// the native part, which reports crashes from before this runs
if (sentryDsn && WALLET_URL !== BUILD_WALLET_URL) {
  // The reports are for who runs the server that the app was built for, and not for those of others
  TurboModuleRegistry.get<TurboModule & { closeNativeSdk(): Promise<void> }>('RNSentry')
    ?.closeNativeSdk()
    .catch(() => {})
} else if (sentryDsn) {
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
