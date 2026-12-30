import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { setGlobalConfig } from '@wallet/core'
import { z } from 'zod'
import { createAndroidApp } from './android.ts'
import { createApp } from './app.ts'
import { createAuth } from './auth.ts'
import { openDatabase } from './db.ts'
import { createSafeFetch } from './safe-fetch.ts'
import { parseTrustLists } from './trust.ts'

const env = z
  .object({
    PORT: z.coerce.number().default(3000),
    WEB_URL: z.url().default('http://localhost:5173'),
    DATABASE_URL: z.string().default('file:wallet.db'),
    AUTH_SECRET: z.string().min(32, 'Set AUTH_SECRET to at least 32 random characters, see .env.example'),
    KEY_ENCRYPTION_SECRET: z.string().optional(),
    TRUST_LISTS: z.string().optional(),
    REQUIRE_TRUSTED_VERIFIERS: z.stringbool().default(false),
    CLIENT_ID: z.string().optional(),
    ANDROID_CERT_SHA256: z.string().optional(),
    COMMIT: z.string().optional(),
    ALLOW_LOCAL_PARTIES: z.stringbool().default(false),
  })
  .parse(process.env)

if (env.ALLOW_LOCAL_PARTIES) {
  console.warn(
    'ALLOW_LOCAL_PARTIES is on: http and internal addresses are reachable. Never use this on a public server.'
  )
  setGlobalConfig({ allowInsecureUrls: true })
}

const db = await openDatabase(env.DATABASE_URL)
const android = createAndroidApp(env.ANDROID_CERT_SHA256)
const app = createApp({
  db,
  webUrl: env.WEB_URL,
  keyEncryptionSecret: env.KEY_ENCRYPTION_SECRET,
  android,
  clientId: env.CLIENT_ID,
  commit: env.COMMIT,
  requireTrustedVerifiers: env.REQUIRE_TRUSTED_VERIFIERS,
  trustLists: parseTrustLists(env.TRUST_LISTS),
  auth: createAuth({ db, secret: env.AUTH_SECRET, webUrl: env.WEB_URL, android }),
  fetch: env.ALLOW_LOCAL_PARTIES ? (url, init) => fetch(url, init as RequestInit) : createSafeFetch(),
})

// The built web app, when there is one. In development Vite serves it
const root = new URL('../../web/dist', import.meta.url).pathname
app.use('*', serveStatic({ root }))
// Where issuers return the user to
app.get('/callback', serveStatic({ root, path: 'index.html' }))
// The download page
app.get('/get', serveStatic({ root, path: 'index.html' }))

serve({ fetch: app.fetch, port: env.PORT }, () => console.log(`Wallet API on http://localhost:${env.PORT}`))
