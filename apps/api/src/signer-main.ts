import { serve } from '@hono/node-server'
import { z } from 'zod'
import { createAndroidApp } from './android.ts'
import { openDatabase } from './db.ts'
import { createSignerApp } from './signer-app.ts'

/** The signer as a service of its own. Only the API may reach it, see docs/docker.md. */
const env = z
  .object({
    PORT: z.coerce.number().default(3001),
    DATABASE_URL: z.string().default('file:signer.db'),
    SIGNER_TOKEN: z.string().min(32, 'Set SIGNER_TOKEN to at least 32 random characters'),
    KEY_ENCRYPTION_SECRET: z.string().min(32, 'Set KEY_ENCRYPTION_SECRET to at least 32 random characters'),
    // The origin that passkeys are used at. It must not come from the API
    WEB_URL: z.url(),
    ANDROID_CERT_SHA256: z.string().optional(),
  })
  .parse(process.env)

const app = createSignerApp({
  db: await openDatabase(env.DATABASE_URL),
  token: env.SIGNER_TOKEN,
  keyEncryptionSecret: env.KEY_ENCRYPTION_SECRET,
  webUrl: env.WEB_URL,
  android: createAndroidApp(env.ANDROID_CERT_SHA256),
})

serve({ fetch: app.fetch, port: env.PORT }, () => console.log(`Signer on port ${env.PORT}`))
