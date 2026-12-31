import { serveStatic } from '@hono/node-server/serve-static'
import * as Sentry from '@sentry/node'
import { setGlobalConfig } from '@wallet/core'
import { MONITORING_OPTIONS } from '@wallet/monitoring'
import { z } from 'zod'
import { createAndroidApp } from './android.ts'
import { createApp } from './app.ts'
import { createAuth } from './auth.ts'
import { parseCatalogs } from './catalog.ts'
import { clientAddress } from './client-address.ts'
import { openDatabase } from './db.ts'
import { createRateLimits } from './rate-limits.ts'
import { checkHasNoKeys, createRemoteSigners } from './remote-signer.ts'
import { createSafeFetch } from './safe-fetch.ts'
import { type NodeEnv, serve } from './serve.ts'
import { parseTrustLists } from './trust.ts'
import { readPage } from './web-app.ts'

/**
 * To receive a credential, the wallet asks the issuer for a token, a nonce and the credential, and each of them can take 15
 * seconds. `stop_grace_period` in compose.yaml has to be longer.
 */
const STOP_WITHIN_MS = 50_000

const env = z
  .object({
    PORT: z.coerce.number().default(3000),
    WEB_URL: z.url().default('http://localhost:5173'),
    DATABASE_URL: z.string().default('file:wallet.db'),
    AUTH_SECRET: z.string().min(32, 'Set AUTH_SECRET to at least 32 random characters, see .env.example'),
    KEY_ENCRYPTION_SECRET: z.string().optional(),
    SIGNER_URL: z.url().optional(),
    SIGNER_TOKEN: z.string().min(32, 'Set SIGNER_TOKEN to the one of the signer').optional(),
    TRUST_LISTS: z.string().optional(),
    CATALOGS: z.string().optional(),
    REQUIRE_TRUSTED_VERIFIERS: z.stringbool().default(false),
    CLIENT_ID: z.string().optional(),
    ALLOW_OWN_SETTINGS: z.stringbool().default(true),
    ANDROID_CERT_SHA256: z.string().optional(),
    COMMIT: z.string().optional(),
    SENTRY_DSN: z.string().optional(),
    TRUSTED_PROXIES: z.coerce.number().int().min(0).default(0),
    ALLOW_LOCAL_PARTIES: z.stringbool().default(false),
  })
  .parse(process.env)

if (env.SENTRY_DSN) {
  Sentry.init({
    ...MONITORING_OPTIONS,
    dsn: env.SENTRY_DSN,
    release: env.COMMIT?.slice(0, 7),
    initialScope: { tags: { part: 'api' } },
  })
}

if (env.ALLOW_LOCAL_PARTIES) {
  console.warn(
    'ALLOW_LOCAL_PARTIES is on: http and internal addresses are reachable. Never use this on a public server.'
  )
  setGlobalConfig({ allowInsecureUrls: true })
}

const db = await openDatabase(env.DATABASE_URL)
const android = createAndroidApp(env.ANDROID_CERT_SHA256)

let remote: ReturnType<typeof createRemoteSigners> | undefined
if (env.SIGNER_URL) {
  if (!env.SIGNER_TOKEN) throw new Error('SIGNER_URL also needs SIGNER_TOKEN')
  await checkHasNoKeys(db)
  remote = createRemoteSigners({ db, url: env.SIGNER_URL, token: env.SIGNER_TOKEN, webUrl: env.WEB_URL, android })
}

const limits = createRateLimits()
const app = createApp({
  db,
  signers: remote?.signers,
  checkSigner: remote?.checkHealth,
  limits,
  clientAddress: ({ headers }, node) =>
    clientAddress(headers, (node as NodeEnv).incoming.socket.remoteAddress, env.TRUSTED_PROXIES),
  webUrl: env.WEB_URL,
  keyEncryptionSecret: env.KEY_ENCRYPTION_SECRET,
  android,
  clientId: env.CLIENT_ID,
  commit: env.COMMIT,
  sentryDsn: env.SENTRY_DSN,
  reportError: Sentry.captureException,
  requireTrustedVerifiers: env.REQUIRE_TRUSTED_VERIFIERS,
  forbidOwnSettings: !env.ALLOW_OWN_SETTINGS,
  trustLists: parseTrustLists(env.TRUST_LISTS),
  catalogs: parseCatalogs(env.CATALOGS),
  auth: createAuth({
    db,
    secret: env.AUTH_SECRET,
    webUrl: env.WEB_URL,
    android,
    enroll: remote?.enroll,
    limitNewWallets: limits.newWallets,
    reportError: Sentry.captureException,
  }),
  fetch: env.ALLOW_LOCAL_PARTIES ? (url, init) => fetch(url, init as RequestInit) : createSafeFetch(),
})

// The built web app, when there is one. In development Vite serves it
const root = new URL('../../web/dist', import.meta.url).pathname
const page = readPage(root, env.SENTRY_DSN)
if (page) {
  // `/callback` is where issuers return the user to, and `/get` the download page. The service worker loads `/index.html`
  app.on('GET', ['/', '/index.html', '/callback', '/get'], (c) => c.html(page))
}
app.use('*', serveStatic({ root }))

serve({
  fetch: app.fetch,
  port: env.PORT,
  stopWithinMs: STOP_WITHIN_MS,
  onListen: () => console.log(`Wallet API on http://localhost:${env.PORT}`),
  async onStop() {
    db.$client.close()
    // Sends the errors that were just reported
    await Sentry.close(2000)
  },
})
