import * as Sentry from '@sentry/react'
import { isMistake, MONITORING_OPTIONS } from '@wallet/monitoring'

// Set by the server in `web-app.ts` of the API, or by `vite.config.ts` for a build of your own. Without it nothing is sent
const dsn =
  document.querySelector<HTMLMetaElement>('meta[name="sentry-dsn"]')?.content || import.meta.env.VITE_SENTRY_DSN
if (dsn) {
  Sentry.init({
    ...MONITORING_OPTIONS,
    dsn,
    // Without interactions, as they have the labels of what was clicked
    integrations: [Sentry.browserTracingIntegration({ enableInp: false })],
    release: import.meta.env.VITE_COMMIT || undefined,
    // Some browsers block them, and the wallet works without
    ignoreErrors: ['Failed to register a ServiceWorker'],
    initialScope: { tags: { part: 'web' } },
  })
}

/** For the errors that TanStack Query catches. */
export function reportMistake(error: unknown): void {
  if (isMistake(error)) Sentry.captureException(error)
}
