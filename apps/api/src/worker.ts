import type { D1Database } from '@cloudflare/workers-types'
import { setGlobalConfig } from '@wallet/core'
import { drizzle } from 'drizzle-orm/d1'
import { createAndroidApp } from './android.ts'
import { type AppOptions, createApp } from './app.ts'
import { createAuth } from './auth.ts'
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
  REQUIRE_TRUSTED_VERIFIERS: string
  CLIENT_ID: string
  ANDROID_CERT_SHA256: string
  COMMIT: string
}

const TIMEOUT_MS = 15_000

/** Cloudflare itself blocks requests from a deployed Worker to internal addresses, so only https is left to check. */
const publicFetch = (async (url: string | URL, init?: RequestInit) => {
  if (new URL(url).protocol !== 'https:') throw new Error('Only https is allowed')
  return fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), ...init })
}) as AppOptions['fetch']

const localFetch = (async (url: string | URL, init?: RequestInit) => fetch(url, init)) as AppOptions['fetch']

/** The API on Cloudflare Workers, with D1 as the database. The migrations are applied when deploying. */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!env.AUTH_SECRET || env.AUTH_SECRET.length < 32) {
      throw new Error('Set the secret AUTH_SECRET to at least 32 random characters')
    }
    const allowLocal = env.ALLOW_LOCAL_PARTIES === 'true'
    if (allowLocal) setGlobalConfig({ allowInsecureUrls: true })

    const db = drizzle(env.DB, { schema })
    const webUrl = new URL(request.url).origin
    const android = createAndroidApp(env.ANDROID_CERT_SHA256)
    const app = createApp({
      db,
      webUrl,
      keyEncryptionSecret: env.KEY_ENCRYPTION_SECRET,
      android,
      clientId: env.CLIENT_ID,
      commit: env.COMMIT,
      requireTrustedVerifiers: env.REQUIRE_TRUSTED_VERIFIERS === 'true',
      trustLists: parseTrustLists(env.TRUST_LISTS),
      // A request only gets here through a host name of this Worker, so the origin can be trusted
      auth: createAuth({ db, secret: env.AUTH_SECRET, webUrl, android }),
      fetch: allowLocal ? localFetch : publicFetch,
    })
    return app.fetch(request)
  },
}
