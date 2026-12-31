import { serveStatic } from '@hono/node-server/serve-static'
import * as Sentry from '@sentry/node'
import { setGlobalConfig } from '@wallet/core'
import { MONITORING_OPTIONS } from '@wallet/monitoring'
import { z } from 'zod'
import {
  type AbandonedWalletOptions,
  deleteAbandonedWallets,
  MIN_ABANDONED_DAYS,
  MIN_ABANDONED_EMPTY_DAYS,
} from './abandoned-wallets.ts'
import { createAndroidApp } from './android.ts'
import { type AppOptions, createApp } from './app.ts'
import { createAuth } from './auth.ts'
import { createBackground } from './background.ts'
import { parseCatalogs } from './catalog.ts'
import { clientAddress } from './client-address.ts'
import { openDatabase } from './db.ts'
import { deleteExpiredRows } from './expired-rows.ts'
import { createPushSender } from './push-subscriptions.ts'
import { createRateLimits } from './rate-limits.ts'
import { checkHasNoKeys, createRemoteSigners } from './remote-signer.ts'
import { createSafeFetch } from './safe-fetch.ts'
import { type NodeEnv, serve } from './serve.ts'
import { parseTrustLists } from './trust.ts'
import { createUserWallets } from './user-wallets.ts'
import { readPage } from './web-app.ts'
import { createPushIdentity } from './web-push.ts'

/**
 * To receive a credential, the wallet asks the issuer for a token, a nonce and the credential, and each of them can take 15
 * seconds. What the server does by itself usually ends sooner, see `TASK_MS` in `background.ts`. `stop_grace_period` in
 * compose.yaml has to be longer.
 */
const STOP_WITHIN_MS = 50_000

/** Compose passes a setting that isn't there as an empty text. */
const days = (min: number) =>
  z.preprocess((value) => (value === '' ? undefined : value), z.coerce.number().int().min(min).optional())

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
    ALLOW_SIGN_UP: z.stringbool().default(true),
    ALLOW_OWN_SETTINGS: z.stringbool().default(true),
    ALLOW_MISTAKES: z.stringbool().default(true),
    ANDROID_CERT_SHA256: z.string().optional(),
    COMMIT: z.string().optional(),
    SENTRY_DSN: z.string().optional(),
    TRUSTED_PROXIES: z.coerce.number().int().min(0).default(0),
    ABANDONED_WALLET_DAYS: days(MIN_ABANDONED_DAYS),
    ABANDONED_EMPTY_WALLET_DAYS: days(MIN_ABANDONED_EMPTY_DAYS),
    VAPID_PRIVATE_KEY: z.string().optional(),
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

const fetchFromOthers: AppOptions['fetch'] = env.ALLOW_LOCAL_PARTIES
  ? (url, init) => fetch(url, init as RequestInit)
  : createSafeFetch()
const settings = {
  db,
  signers: remote?.signers,
  webUrl: env.WEB_URL,
  keyEncryptionSecret: env.KEY_ENCRYPTION_SECRET,
  android,
  clientId: env.CLIENT_ID,
  requireTrustedVerifiers: env.REQUIRE_TRUSTED_VERIFIERS,
  forbidOwnSettings: !env.ALLOW_OWN_SETTINGS,
  allowMistakes: env.ALLOW_MISTAKES,
  trustLists: parseTrustLists(env.TRUST_LISTS),
  catalogs: parseCatalogs(env.CATALOGS),
  fetch: fetchFromOthers,
}
const wallets = createUserWallets(settings)
const pushIdentity = env.VAPID_PRIVATE_KEY ? await createPushIdentity(env.VAPID_PRIVATE_KEY, env.WEB_URL) : undefined

const abandoned: AbandonedWalletOptions = {
  db,
  signers: wallets.signers,
  afterDays: env.ABANDONED_WALLET_DAYS,
  emptyAfterDays: env.ABANDONED_EMPTY_WALLET_DAYS,
  checkSigner: remote?.checkHealth,
  reportError: Sentry.captureException,
}
if (remote && (abandoned.emptyAfterDays ?? MIN_ABANDONED_DAYS) < MIN_ABANDONED_DAYS) {
  throw new Error(`With SIGNER_URL, ABANDONED_EMPTY_WALLET_DAYS has to be at least ${MIN_ABANDONED_DAYS}`)
}
for (const [what, after] of [
  ['Wallets', abandoned.afterDays],
  ['Empty wallets', abandoned.emptyAfterDays],
]) {
  if (after) console.log(`${what} that nobody used for ${after} days are deleted for good`)
}

const background = createBackground({
  db,
  wallets,
  fetch: fetchFromOthers,
  push: pushIdentity && createPushSender({ db, vault: wallets.vault, identity: pushIdentity, fetch: fetchFromOthers }),
  checkSigner: remote?.checkHealth,
  reportError: Sentry.captureException,
  async housekeeping(isStopping) {
    await deleteExpiredRows(db, (userId, keyId) => wallets.signers(userId).signer.deleteKey(keyId))
    const { deleted, refused } = await deleteAbandonedWallets(abandoned, isStopping)
    if (deleted > 0) console.log(`Wallets deleted for good, as nobody used them any more: ${deleted}`)
    if (refused > 0) {
      console.log(`Wallets kept, as the signer knows of a use in the last ${MIN_ABANDONED_DAYS} days: ${refused}`)
    }
  },
})

const limits = createRateLimits()
const app = createApp({
  ...settings,
  wallets,
  background: true,
  forbidSignUp: !env.ALLOW_SIGN_UP,
  pushKey: pushIdentity?.publicKey,
  checkSigner: remote?.checkHealth,
  limits,
  clientAddress: ({ headers }, node) =>
    clientAddress(headers, (node as NodeEnv).incoming.socket.remoteAddress, env.TRUSTED_PROXIES),
  commit: env.COMMIT,
  sentryDsn: env.SENTRY_DSN,
  reportError: Sentry.captureException,
  auth: createAuth({
    db,
    secret: env.AUTH_SECRET,
    webUrl: env.WEB_URL,
    android,
    enroll: remote?.enroll,
    forbidSignUp: !env.ALLOW_SIGN_UP,
    limitNewWallets: limits.newWallets,
    reportError: Sentry.captureException,
  }),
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
  onListen() {
    console.log(`Wallet API on http://localhost:${env.PORT}`)
    background.start()
  },
  finish: background.stop,
  async onStop() {
    db.$client.close()
    // Sends the errors that were just reported
    await Sentry.close(2000)
  },
})
