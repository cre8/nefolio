import { type TrustListState, Wallet, WalletError, type WalletErrorCode, type WalletOptions } from '@wallet/core'
import { webCrypto } from '@wallet/core/webcrypto'
import { Hono } from 'hono'
import { createMiddleware } from 'hono/factory'
import { validator } from 'hono/validator'
import { z } from 'zod'
import type { AndroidApp } from './android.ts'
import type { Auth } from './auth.ts'
import { createConfirmations } from './confirmation.ts'
import { createProvider } from './provider.ts'
import type { Database } from './schema.ts'
import { securityHeaders } from './security-headers.ts'
import { createSessions } from './sessions.ts'
import { createStores } from './stores.ts'
import { createTrust } from './trust.ts'

const ERROR_STATUS: Record<WalletErrorCode, 400 | 403 | 404 | 409 | 422 | 502> = {
  invalid_request: 400,
  untrusted: 403,
  not_confirmed: 403,
  request_not_found: 404,
  no_matching_credential: 409,
  unsupported: 422,
  issuer_error: 502,
  verifier_error: 502,
}

const zReceive = z.object({ input: z.string().trim().min(1).max(100_000) })
/** The request that a website passed to the Digital Credentials API. The client reports which website that is. */
const zReceiveDcApi = z.object({
  protocol: z.string().max(100),
  data: z
    .record(z.string(), z.unknown())
    .refine((data) => JSON.stringify(data).length <= 100_000, { error: 'The request is too large' }),
  origin: z.string().max(1000),
})
/** The whole URL that an issuer redirected the user to. */
const zAuthorizationResponse = z.object({ url: z.string().max(10_000) })
const zSelection = z.object({
  selection: z.record(z.string(), z.string()).optional(),
  choices: z.array(z.int().min(0)).optional(),
})
const zApprove = zSelection.extend({
  txCode: z.string().max(100).optional(),
  /** The response of the passkey to the options of `/requests/:id/confirmation`. A presentation needs it. */
  confirmation: z
    .object({
      id: z.string(),
      rawId: z.string(),
      type: z.literal('public-key'),
      response: z.object({ clientDataJSON: z.string(), authenticatorData: z.string(), signature: z.string() }),
    })
    .optional(),
})

/** Validates the body, and reports what is wrong with it in the format of the other errors. */
const json = <Schema extends z.ZodType>(schema: Schema) =>
  validator('json', (value): z.output<Schema> => {
    const result = schema.safeParse(value)
    if (!result.success) throw new WalletError('invalid_request', z.prettifyError(result.error))
    return result.data
  })

function imageResponse(image: Response | undefined): Response {
  const type = image?.headers.get('content-type') ?? ''
  if (!image?.body || !type.startsWith('image/')) return new Response(null, { status: 404 })
  return new Response(image.body, {
    headers: {
      'Content-Type': type,
      'Cache-Control': 'private, max-age=604800, immutable',
      // An SVG could have scripts, if it is opened by itself
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      'X-Content-Type-Options': 'nosniff',
    },
  })
}

/** Without the certificates, which are large and which clients have no use for. */
const trustListView = ({ url, checkedAt, error, list }: TrustListState) => ({
  url,
  checkedAt,
  error,
  list: list && {
    role: list.role,
    operator: list.operator,
    territory: list.territory,
    nextUpdate: list.nextUpdate,
    entities: [...new Set(list.anchors.map(({ name }) => name))],
  },
})

export interface AppOptions {
  db: Database
  auth: Auth
  /** The origin that browsers and issuers reach the wallet at. */
  webUrl: string
  /** Set when there is an Android app for this wallet. */
  android?: AndroidApp
  /** The URLs of the trust lists. Without any, nobody is trusted. */
  trustLists: string[]
  /** Refuse verifiers that are not on a trust list, instead of leaving it to the user. */
  requireTrustedVerifiers?: boolean
  fetch: WalletOptions['fetch']
  /** The `client_id` at issuers where the user signs in, for those that only accept registered clients. */
  clientId?: string
  /** Where the web app reports errors to, if anywhere. */
  sentryDsn?: string
  /** Gets the errors that nobody expected, which clients only see as `server_error`. */
  reportError?: (error: unknown) => void
  /** The commit that the server was built from. Unknown when it wasn't deployed by the workflow. */
  commit?: string
}

export function createApp(options: AppOptions) {
  const { db, auth, fetch, webUrl, android, clientId } = options
  const provider = createProvider(db, webUrl)
  const headers = Object.entries(securityHeaders(options.sentryDsn))
  const trust = createTrust({ db, urls: options.trustLists, fetch })

  type Variables = {
    wallet: Wallet
    confirmations: ReturnType<typeof createConfirmations>
    sessions: ReturnType<typeof createSessions>
  }
  const withWallet = createMiddleware<{ Variables: Variables }>(async (c, next) => {
    const session = await auth.api.getSession({ headers: c.req.raw.headers })
    if (!session) return c.json({ error: 'unauthorized', message: 'Sign in first' }, 401)
    const confirmations = createConfirmations({ db, webUrl, android, userId: session.user.id })
    c.set('confirmations', confirmations)
    c.set('sessions', createSessions({ db, userId: session.user.id, currentId: session.session.id }))
    c.set(
      'wallet',
      new Wallet({
        ...createStores(db, session.user.id),
        crypto: webCrypto,
        fetch,
        provider,
        trust,
        requireTrustedVerifiers: options.requireTrustedVerifiers,
        confirmPresentation: confirmations.verify,
        clientId: clientId || undefined,
        redirectUri: `${webUrl}/callback`,
      })
    )
    await next()
  })

  const wallet = new Hono<{ Variables: Variables }>()
    .use(withWallet)
    .get('/credentials', async (c) => c.json(await c.var.wallet.listCredentials()))
    .delete('/credentials/:id', async (c) => {
      await c.var.wallet.deleteCredential(c.req.param('id'))
      return c.body(null, 204)
    })
    .post('/credentials/:id/renew', async (c) => c.json(await c.var.wallet.renewCredential(c.req.param('id'))))
    .post('/deferred-credentials/check', async (c) => c.json(await c.var.wallet.checkDeferred()))
    .delete('/deferred-credentials/:id', async (c) => {
      await c.var.wallet.cancelDeferred(c.req.param('id'))
      return c.body(null, 204)
    })
    .get('/credentials/statuses', async (c) => c.json(await c.var.wallet.credentialStatuses()))
    // Not loaded from the issuer by the browser, as the issuer would then see when a user opens the wallet
    .get('/credentials/:id/image', async (c) => {
      return imageResponse(await c.var.wallet.fetchImage(c.req.param('id'), c.req.query('url') ?? ''))
    })
    .get('/history', async (c) => c.json(await c.var.wallet.listHistory()))
    .delete('/history/:id', async (c) => {
      await c.var.wallet.deleteHistoryEntry(c.req.param('id'))
      return c.body(null, 204)
    })
    .get('/sessions', async (c) => c.json(await c.var.sessions.list()))
    // All but the one that asks
    .delete('/sessions/others', async (c) => {
      await c.var.sessions.signOutOthers()
      return c.body(null, 204)
    })
    .delete('/sessions/:id', async (c) => {
      await c.var.sessions.signOut(c.req.param('id'))
      return c.body(null, 204)
    })
    .get('/trust-lists', async (c) => c.json((await trust.states()).map(trustListView)))
    .post('/trust-lists/check', async (c) => c.json((await trust.check()).map(trustListView)))
    // A request is received, shown to the user, and then approved or declined. How it arrived, and how the
    // response is delivered, is up to the client: a scanned QR code, or the Digital Credentials API.
    .post('/requests', json(zReceive), async (c) =>
      c.json(await c.var.wallet.receiveRequest(c.req.valid('json').input), 201)
    )
    .post('/requests/dc-api', json(zReceiveDcApi), async (c) =>
      c.json(await c.var.wallet.receiveDcApiRequest(c.req.valid('json')), 201)
    )
    .get('/requests/:id/image', async (c) =>
      imageResponse(await c.var.wallet.fetchOfferImage(c.req.param('id'), c.req.query('url') ?? ''))
    )
    // The user confirms with a passkey what they are about to share
    .post('/requests/:id/confirmation', json(zSelection), async (c) =>
      c.json(await c.var.confirmations.start(c.req.param('id'), c.req.valid('json')))
    )
    .post('/requests/:id/approve', json(zApprove), async (c) =>
      c.json(await c.var.wallet.approve(c.req.param('id'), c.req.valid('json')))
    )
    .post('/requests/:id/decline', async (c) => {
      await c.var.wallet.decline(c.req.param('id'))
      return c.body(null, 204)
    })
    // The user is back from the issuer
    .post('/authorization-responses', json(zAuthorizationResponse), async (c) =>
      c.json(await c.var.wallet.completeAuthorization(c.req.valid('json').url))
    )

  return (
    new Hono()
      .onError((error, c) => {
        if (error instanceof WalletError) {
          return c.json({ error: error.code, message: error.message }, ERROR_STATUS[error.code])
        }
        console.error(error)
        options.reportError?.(error)
        return c.json({ error: 'server_error', message: 'Something went wrong' }, 500)
      })
      // Also for the web app, when `main.ts` serves it
      .use(async (c, next) => {
        await next()
        for (const [name, value] of headers) {
          // Images have a stricter policy
          if (!c.res.headers.has(name)) c.header(name, value)
        }
      })
      .get('/api/health', (c) => c.json({ status: 'ok', commit: options.commit?.slice(0, 7) || null }))
      .get('/.well-known/assetlinks.json', (c) => c.json(android?.assetLinks ?? []))
      // A passkey can't be added to a wallet: with a stolen session, someone could then confirm presentations with their own
      .on(
        ['GET', 'POST'],
        ['/api/auth/passkey/generate-register-options', '/api/auth/passkey/verify-registration'],
        async (c, next) => {
          if (!(await auth.api.getSession({ headers: c.req.raw.headers }))) return next()
          return c.json({ error: 'signed_in', message: 'Sign out to create another wallet' }, 403)
        }
      )
      .on(['GET', 'POST'], '/api/auth/*', (c) => auth.handler(c.req.raw))
      // For issuers, so without a session
      .get('/api/wallet-provider', (c) =>
        c.json({
          name: 'Nefolio',
          certification: 'None. This wallet is for testing only, and keeps its keys in software.',
          certificate: `${webUrl}/api/wallet-provider/certificate.pem`,
        })
      )
      .get('/api/wallet-provider/certificate.pem', async (c) =>
        c.body(await provider.rootCertificate(), 200, { 'Content-Type': 'application/x-pem-file' })
      )
      .get('/api/wallet-provider/status-list', async (c) =>
        c.body(await provider.statusListJwt(), 200, {
          'Content-Type': 'application/statuslist+jwt',
          'Cache-Control': 'public, max-age=3600',
        })
      )
      .route('/api', wallet)
  )
}

export type AppType = ReturnType<typeof createApp>
