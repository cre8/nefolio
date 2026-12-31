import type { RegistrationResponseJSON } from '@simplewebauthn/server'
import {
  type TrustListState,
  Wallet,
  WalletError,
  type WalletErrorCode,
  type WalletOptions,
  type WalletStorage,
} from '@wallet/core'
import { webCrypto } from '@wallet/core/webcrypto'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { createMiddleware } from 'hono/factory'
import { validator } from 'hono/validator'
import { z } from 'zod'
import type { AndroidApp } from './android.ts'
import type { Auth } from './auth.ts'
import type { CatalogCache, parseCatalogs } from './catalog.ts'
import { CLIENT_ADDRESS_HEADER } from './client-address.ts'
import { createDatabaseCheck } from './health.ts'
import { createKeyVault, KeyVaultError } from './key-vault.ts'
import { zSettingsChange } from './own-settings.ts'
import { listPasskeys } from './passkeys.ts'
import { createProtocolLog, type ProtocolLogStore } from './protocol-log.ts'
import { createProvider } from './provider.ts'
import { createRateLimits, type RateLimits, TooManyRequestsError } from './rate-limits.ts'
import type { Database } from './schema.ts'
import { securityHeaders } from './security-headers.ts'
import { createSessions } from './sessions.ts'
import { createSetups, type Setup } from './setup.ts'
import { createLocalSigners, type Signers, type UserSigner } from './signers.ts'
import { createStatusListCache } from './status-lists.ts'
import { createStores } from './stores.ts'
import { isDeleted } from './users.ts'
import { deleteWallet } from './wallet-deletion.ts'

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

/** The largest is a request with 100,000 characters, which can take several bytes each. */
const MAX_BODY_BYTES = 1024 * 1024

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
const zCredentialId = z.string().min(1).max(100)
const zSelection = z.object({
  /** One credential for a query, or a list for those that allow several. Which ones do is up to the request. */
  selection: z
    .record(z.string().max(1000), z.union([zCredentialId, z.array(zCredentialId).min(1).max(100)]))
    .refine((selection) => Object.keys(selection).length <= 100, { error: 'Too many queries' })
    .optional(),
  choices: z.array(z.int().min(0)).max(100).optional(),
})
/** The response of a passkey to the options it was asked to confirm. */
const zConfirmation = z.object({
  id: z.string(),
  rawId: z.string(),
  type: z.literal('public-key'),
  response: z.object({ clientDataJSON: z.string(), authenticatorData: z.string(), signature: z.string() }),
})
const zApprove = zSelection.extend({
  txCode: z.string().max(100).optional(),
  /** For the options of `/requests/:id/confirmation`. A presentation needs it. */
  confirmation: zConfirmation.optional(),
})
const zPasskeyName = z.object({ name: z.string().trim().min(1).max(64) })
const zAddPasskey = zPasskeyName.extend({
  registration: z.object({
    id: z.string(),
    rawId: z.string(),
    type: z.literal('public-key'),
    response: z.object({
      clientDataJSON: z.string(),
      attestationObject: z.string(),
      transports: z
        .array(z.string().regex(/^[\w-]{1,32}$/))
        .max(10)
        .optional(),
    }),
  }),
  confirmation: zConfirmation,
})
/** For what the user confirms without anything else to send. */
const zConfirmed = z.object({ confirmation: zConfirmation })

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
const trustListView = ({ url, checkedAt, error, list }: TrustListState, own: boolean) => ({
  url,
  /** Whether the user added it. */
  own,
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
  /** The lists of credentials that users can pick from. Without any, there is nothing to pick. */
  catalogs?: ReturnType<typeof parseCatalogs>
  /** Set when an app only lives for one request. */
  catalogCache?: CatalogCache
  /** Refuse verifiers that are not on a trust list, instead of leaving it to the user. */
  requireTrustedVerifiers?: boolean
  /** Use these settings for all users, instead of letting them change those of their own wallet. */
  forbidOwnSettings?: boolean
  /** Encrypts the private keys and the tokens in the database. Without it they are in there in the clear. */
  keyEncryptionSecret?: string
  /** What signs, when it is not this server itself. See `remote-signer.ts`. */
  signers?: Signers
  /** Whether that can be used. */
  checkSigner?: () => Promise<boolean>
  /** Who sent a request, as far as that can be believed. `env` is what the server passes to `fetch`. */
  clientAddress?: (request: Request, env: unknown) => string | undefined
  /** Set when an app only lives for one request. */
  limits?: RateLimits
  fetch: WalletOptions['fetch']
  /** The `client_id` at issuers where the user signs in, for those that only accept registered clients. */
  clientId?: string
  /** Where the web app reports errors to, if anywhere. */
  sentryDsn?: string
  /** Gets the errors that nobody expected, which clients only see as `server_error`. */
  reportError?: (error: unknown) => void
  /** The commit that the server was built from. Unknown when `COMMIT` wasn't set for the build. */
  commit?: string
}

export function createApp(options: AppOptions) {
  const { db, auth, fetch, webUrl, android } = options
  const vault = createKeyVault(db, options.keyEncryptionSecret)
  const signers = options.signers ?? createLocalSigners({ db, vault, webUrl, android })
  const checkDatabase = createDatabaseCheck(db)
  const limits = options.limits ?? createRateLimits()
  const deleteKey = (userId: string, keyId: string) => signers(userId).signer.deleteKey(keyId)
  const provider = createProvider(vault, webUrl)
  const headers = Object.entries(securityHeaders(options.sentryDsn))
  const setupOf = createSetups(options)
  const statusLists = createStatusListCache(db)

  type Variables = {
    wallet: Wallet
    storage: WalletStorage
    protocolLog: ProtocolLogStore
    signer: UserSigner
    setup: Setup
    user: { id: string; name: string }
    sessions: ReturnType<typeof createSessions>
  }
  const takeFrom = (limit: keyof RateLimits, userId: string) => {
    const retryAfter = limits[limit](userId)
    if (retryAfter !== undefined) throw new TooManyRequestsError(retryAfter)
  }
  /** For what is limited further, as it makes the wallet send requests to others. */
  const limited = (limit: keyof RateLimits) =>
    createMiddleware<{ Variables: Variables }>(async (c, next) => {
      takeFrom(limit, c.var.user.id)
      await next()
    })

  const withWallet = createMiddleware<{ Variables: Variables }>(async (c, next) => {
    const session = await auth.api.getSession({ headers: c.req.raw.headers })
    if (!session) return c.json({ error: 'unauthorized', message: 'Sign in first' }, 401)
    takeFrom('api', session.user.id)
    const signer = signers(session.user.id)
    c.set('signer', signer)
    c.set('user', session.user)
    c.set('sessions', createSessions({ db, userId: session.user.id, currentId: session.session.id }))
    const { storage } = createStores(db, session.user.id, vault, deleteKey)
    c.set('storage', storage)
    const log = createProtocolLog(db, session.user.id)
    c.set('protocolLog', log)
    const setup = await setupOf(session.user.id)
    c.set('setup', setup)
    c.set(
      'wallet',
      new Wallet({
        storage,
        signer: signer.signer,
        crypto: webCrypto,
        fetch,
        provider,
        trust: setup.trust,
        requireTrustedVerifiers: setup.requireTrustedVerifiers,
        clientId: setup.clientId,
        formerClientId: setup.serverClientId,
        redirectUri: `${webUrl}/callback`,
        statusLists,
        log,
        setup: setup.changes.length > 0 ? setup.changes : undefined,
      })
    )
    await next()
  })

  /** The server only asks issuers and catalogs that the user chose this often. */
  const limitedCatalogs = createMiddleware<{ Variables: Variables }>(async (c, next) => {
    if (c.var.setup.ownCatalogs) takeFrom('background', c.var.user.id)
    await next()
  })
  const trustListViews = ({ isOwnList }: Setup, states: TrustListState[]) =>
    states.map((state) => trustListView(state, isOwnList(state.url)))

  /** What an issuer has. It is the same for each user without a setup of their own. */
  const describeWith =
    ({ wallet, setup, user }: Variables) =>
    (issuer: string) => {
      // Only for what is not cached. A catalog can name several issuers, and each change of the settings loads them again
      if (setup.ownCatalogs) takeFrom('background', user.id)
      return wallet.describeIssuer(issuer)
    }

  const wallet = new Hono<{ Variables: Variables }>()
    .use(withWallet)
    .get('/credentials', async (c) => c.json(await c.var.wallet.listCredentials()))
    .delete('/credentials/:id', async (c) => {
      await c.var.wallet.deleteCredential(c.req.param('id'))
      return c.body(null, 204)
    })
    .post('/credentials/:id/renew', limited('background'), async (c) =>
      c.json(await c.var.wallet.renewCredential(c.req.param('id')))
    )
    .post('/deferred-credentials/check', async (c) => c.json(await c.var.wallet.checkDeferred()))
    .delete('/deferred-credentials/:id', async (c) => {
      await c.var.wallet.cancelDeferred(c.req.param('id'))
      return c.body(null, 204)
    })
    .get('/credentials/statuses', limited('background'), async (c) => c.json(await c.var.wallet.credentialStatuses()))
    .post('/credentials/:id/status/check', limited('requests'), async (c) =>
      c.json({ status: (await c.var.wallet.checkCredentialStatus(c.req.param('id'))) ?? null })
    )
    // Not loaded from the issuer by the browser, as the issuer would then see when a user opens the wallet
    .get('/credentials/:id/image', async (c) => {
      return imageResponse(await c.var.wallet.fetchImage(c.req.param('id'), c.req.query('url') ?? ''))
    })
    .get('/history', async (c) => c.json(await c.var.wallet.listHistory()))
    .delete('/history/:id', async (c) => {
      await c.var.wallet.deleteHistoryEntry(c.req.param('id'))
      return c.body(null, 204)
    })
    // Requests that failed before they got an entry in the history
    .get('/protocol-logs', async (c) => c.json(await c.var.protocolLog.listFailed()))
    .get('/protocol-logs/:id', async (c) => c.json(await c.var.protocolLog.get(c.req.param('id'))))
    // For a bug report. A link in the web app downloads it
    .get('/protocol-logs/:id/export', async (c) => {
      const log = await c.var.protocolLog.get(c.req.param('id'))
      const content = { wallet: 'Nefolio', commit: options.commit, exportedAt: new Date().toISOString(), log }
      return c.body(JSON.stringify(content, null, 2), 200, {
        'Content-Type': 'application/json',
        'Content-Disposition': 'attachment; filename="protocol-log.json"',
      })
    })
    .delete('/protocol-logs/:id', async (c) => {
      await c.var.protocolLog.delete(c.req.param('id'))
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
    .get('/passkeys', async (c) => c.json(await listPasskeys(db, c.var.user.id)))
    // Each change is confirmed with a passkey that the wallet already has
    .post('/passkeys/registration', json(zPasskeyName), async (c) =>
      c.json(await c.var.signer.passkeys.startAdding({ name: c.req.valid('json').name, userName: c.var.user.name }))
    )
    .post('/passkeys', json(zAddPasskey), async (c) => {
      const { name, registration, confirmation } = c.req.valid('json')
      await c.var.signer.passkeys.add(name, registration as RegistrationResponseJSON, confirmation)
      return c.body(null, 204)
    })
    .post('/passkeys/:id/removal', async (c) => c.json(await c.var.signer.passkeys.startRemoving(c.req.param('id'))))
    .post('/passkeys/:id/remove', json(zConfirmed), async (c) => {
      await c.var.signer.passkeys.remove(c.req.param('id'), c.req.valid('json').confirmation)
      return c.body(null, 204)
    })
    // Also with the passkey, so that a stolen session is not enough
    .post('/wallet/deletion', limited('requests'), async (c) => c.json(await c.var.signer.deletion.start()))
    .post('/wallet/delete', limited('requests'), json(zConfirmed), async (c) => {
      await deleteWallet({ db, signers }, c.var.user.id, c.req.valid('json').confirmation)
      c.var.setup.forget()
      return c.body(null, 204)
    })
    .get('/settings', (c) => c.json(c.var.setup.view()))
    // Without the passkey: whoever is trusted through a list of the user is shown as such, see docs/protocols.md
    .patch('/settings', limited('requests'), json(zSettingsChange), async (c) =>
      c.json(await c.var.setup.change(c.req.valid('json')))
    )
    .get('/trust-lists', limited('background'), async (c) =>
      c.json(trustListViews(c.var.setup, await c.var.setup.trust.states()))
    )
    .post('/trust-lists/check', limited('requests'), async (c) =>
      c.json(trustListViews(c.var.setup, await c.var.setup.trust.check()))
    )
    .get('/catalogs', limitedCatalogs, async (c) => c.json(await c.var.setup.catalogs.list(describeWith(c.var))))
    .get('/catalogs/image', limitedCatalogs, async (c) =>
      imageResponse(await c.var.setup.catalogs.fetchImage(c.req.query('url') ?? '', describeWith(c.var)))
    )
    // A request is received, shown to the user, and then approved or declined. How it arrived, and how the
    // response is delivered, is up to the client: a scanned QR code, or the Digital Credentials API.
    .post('/requests', limited('requests'), json(zReceive), async (c) =>
      c.json(await c.var.wallet.receiveRequest(c.req.valid('json').input), 201)
    )
    .post('/requests/dc-api', limited('requests'), json(zReceiveDcApi), async (c) =>
      c.json(await c.var.wallet.receiveDcApiRequest(c.req.valid('json')), 201)
    )
    .get('/requests/:id/image', async (c) =>
      imageResponse(await c.var.wallet.fetchOfferImage(c.req.param('id'), c.req.query('url') ?? ''))
    )
    // The user confirms with a passkey what they are about to share
    .post('/requests/:id/confirmation', json(zSelection), async (c) => {
      const request = await c.var.storage.getRequest(c.req.param('id'))
      if (request?.type !== 'presentation') {
        throw new WalletError('request_not_found', 'The request expired or was already handled')
      }
      return c.json(await c.var.signer.startConfirmation(request, c.req.valid('json')))
    })
    .post('/requests/:id/approve', limited('requests'), json(zApprove), async (c) =>
      c.json(await c.var.wallet.approve(c.req.param('id'), c.req.valid('json')))
    )
    .post('/requests/:id/decline', async (c) => {
      await c.var.wallet.decline(c.req.param('id'))
      return c.body(null, 204)
    })
    // The user is back from the issuer
    .post('/authorization-responses', limited('requests'), json(zAuthorizationResponse), async (c) =>
      c.json(await c.var.wallet.completeAuthorization(c.req.valid('json').url))
    )

  return (
    new Hono()
      .onError(async (error, c) => {
        const { user } = c.var as Partial<Variables>
        // Whatever failed, it is because another client just deleted the wallet
        if (user && (await isDeleted(db, user.id).catch(() => false))) {
          return c.json({ error: 'unauthorized', message: 'This wallet was deleted' }, 401)
        }
        if (error instanceof WalletError) {
          return c.json({ error: error.code, message: error.message, log: error.logId }, ERROR_STATUS[error.code])
        }
        if (error instanceof TooManyRequestsError) {
          c.header('Retry-After', String(error.retryAfter))
          return c.json({ error: 'too_many_requests', message: error.message }, 429)
        }
        console.error(error)
        options.reportError?.(error)
        if (error instanceof KeyVaultError) return c.json({ error: 'server_error', message: error.message }, 500)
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
      .use(
        bodyLimit({
          maxSize: MAX_BODY_BYTES,
          onError: (c) => c.json({ error: 'too_large', message: 'The request is too large' }, 413),
        })
      )
      .get('/api/health', async (c) => {
        const healthy = (await Promise.all([checkDatabase(), options.checkSigner?.() ?? true])).every(Boolean)
        const commit = options.commit?.slice(0, 7) || null
        return c.json({ status: healthy ? 'ok' : 'unavailable', commit }, healthy ? 200 : 503)
      })
      // For what restarts the server when it is unhealthy. That doesn't help when only the signer is down
      .get('/api/health/live', async (c) => {
        const healthy = await checkDatabase()
        return c.json({ status: healthy ? 'ok' : 'unavailable' }, healthy ? 200 : 503)
      })
      .get('/.well-known/assetlinks.json', (c) => c.json(android?.assetLinks ?? []))
      // These are only for new wallets. `/api/passkeys` adds one to a wallet, and asks for a confirmation. `auth.ts` refuses
      // it too, whatever the path looks like
      .on(
        ['GET', 'POST'],
        ['/api/auth/passkey/generate-register-options', '/api/auth/passkey/verify-registration'],
        async (c, next) => {
          if (!(await auth.api.getSession({ headers: c.req.raw.headers }))) return next()
          return c.json({ error: 'signed_in', message: 'Sign out to create another wallet' }, 403)
        }
      )
      .on(['GET', 'POST'], '/api/auth/*', async (c) => {
        const headers = new Headers(c.req.raw.headers)
        headers.delete(CLIENT_ADDRESS_HEADER)
        const address = options.clientAddress?.(c.req.raw, c.env)
        if (address) headers.set(CLIENT_ADDRESS_HEADER, address)
        const response = await auth.handler(new Request(c.req.raw, { headers }))
        // Better Auth has a format and a header of its own for these
        if (response.status === 429) throw new TooManyRequestsError(Number(response.headers.get('x-retry-after')) || 60)
        return response
      })
      // For issuers, so without a session
      .get('/api/wallet-provider', (c) =>
        c.json({
          name: 'Nefolio',
          certification:
            'None. This wallet is for testing only. Its keys are in software, and the server can use them by itself.',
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
