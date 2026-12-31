import type { D1Database } from '@cloudflare/workers-types'
import * as Sentry from '@sentry/cloudflare'
import { setGlobalConfig } from '@wallet/core'
import type { ProviderCache } from '@wallet/core/provider'
import { MONITORING_OPTIONS } from '@wallet/monitoring'
import { drizzle } from 'drizzle-orm/d1'
import { createAndroidApp } from './android.ts'
import { type AppOptions, createApp } from './app.ts'
import { createAuth } from './auth.ts'
import { type CatalogCache, parseCatalogs } from './catalog.ts'
import { createRateLimits } from './rate-limits.ts'
import * as schema from './schema.ts'
import { parseTrustLists } from './trust.ts'

/** The bindings in `apps/web/cloudflare.config.ts`. */
export interface Env {
  DB: D1Database
  AUTH_SECRET: string
  /** Not set by default. */
  KEY_ENCRYPTION_SECRET?: string
  ALLOW_LOCAL_PARTIES: string
  TRUST_LISTS: string
  CATALOGS: string
  REQUIRE_TRUSTED_VERIFIERS: string
  CLIENT_ID: string
  ALLOW_SIGN_UP: string
  ALLOW_OWN_SETTINGS: string
  ALLOW_MISTAKES: string
  ANDROID_CERT_SHA256: string
  COMMIT: string
  SENTRY_DSN: string
}

const TIMEOUT_MS = 15_000

const catalogCache: CatalogCache = new Map()
const limits = createRateLimits()
const providerCache: ProviderCache = {}

/** Cloudflare itself blocks requests from a deployed Worker to internal addresses, so only https is left to check. */
const publicFetch = (async (url: string | URL, init?: RequestInit) => {
  if (new URL(url).protocol !== 'https:') throw new Error('Only https is allowed')
  return fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), ...init })
}) as AppOptions['fetch']

const localFetch = (async (url: string | URL, init?: RequestInit) => fetch(url, init)) as AppOptions['fetch']

/** The API on Cloudflare Workers, with D1 as the database. The migrations are applied when deploying. */
const worker = {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!env.AUTH_SECRET || env.AUTH_SECRET.length < 32) {
      throw new Error('Set the secret AUTH_SECRET to at least 32 random characters')
    }
    const allowLocal = env.ALLOW_LOCAL_PARTIES === 'true'
    if (allowLocal) setGlobalConfig({ allowInsecureUrls: true })

    const db = drizzle(env.DB, { schema })
    const webUrl = new URL(request.url).origin
    const android = createAndroidApp(env.ANDROID_CERT_SHA256)
    // So that a typo doesn't allow what the operator wanted to forbid
    const forbidSignUp = env.ALLOW_SIGN_UP !== 'true'
    const app = createApp({
      db,
      webUrl,
      keyEncryptionSecret: env.KEY_ENCRYPTION_SECRET,
      android,
      clientId: env.CLIENT_ID,
      commit: env.COMMIT,
      sentryDsn: env.SENTRY_DSN,
      reportError: Sentry.captureException,
      requireTrustedVerifiers: env.REQUIRE_TRUSTED_VERIFIERS === 'true',
      forbidSignUp,
      // As above
      forbidOwnSettings: env.ALLOW_OWN_SETTINGS !== 'true',
      allowMistakes: env.ALLOW_MISTAKES === 'true',
      trustLists: parseTrustLists(env.TRUST_LISTS),
      catalogs: parseCatalogs(env.CATALOGS),
      catalogCache,
      limits,
      providerCache,
      // Cloudflare sets it, whatever the client sends
      clientAddress: ({ headers }) => headers.get('cf-connecting-ip') ?? undefined,
      // A request only gets here through a host name of this Worker, so the origin can be trusted
      auth: createAuth({
        db,
        secret: env.AUTH_SECRET,
        webUrl,
        android,
        forbidSignUp,
        limitNewWallets: limits.newWallets,
        reportError: Sentry.captureException,
      }),
      fetch: allowLocal ? localFetch : publicFetch,
    })
    return app.fetch(request)
  },
}

export default Sentry.withSentry(
  (env: Env) => ({
    ...MONITORING_OPTIONS,
    // Without it nothing is sent
    dsn: env.SENTRY_DSN || undefined,
    release: env.COMMIT ? env.COMMIT.slice(0, 7) : undefined,
    initialScope: { tags: { part: 'api' } },
  }),
  worker
)
