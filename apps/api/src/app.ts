import type { RegistrationResponseJSON } from '@simplewebauthn/server'
import {
  checkMistakesAllowed,
  ISSUANCE_MISTAKES,
  PRESENTATION_MISTAKES,
  type TrustListState,
  WalletError,
  type WalletErrorCode,
} from '@wallet/core'
import { WALLET_STATUS_LIST_TTL } from '@wallet/core/provider'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { createMiddleware } from 'hono/factory'
import { validator } from 'hono/validator'
import { z } from 'zod'
import { revokedAt, revokedEntries } from './attestation-status.ts'
import type { Auth } from './auth.ts'
import { CLIENT_ADDRESS_HEADER, networkOf } from './client-address.ts'
import { createDatabaseCheck, createWriteCheck } from './health.ts'
import { KeyVaultError } from './key-vault.ts'
import { loggable } from './loggable.ts'
import { zSettingsChange } from './own-settings.ts'
import { listPasskeys } from './passkeys.ts'
import { createPushSubscriptions } from './push-subscriptions.ts'
import { createRateLimits, type RateLimits, TooManyRequestsError } from './rate-limits.ts'
import { securityHeaders } from './security-headers.ts'
import { createSessions } from './sessions.ts'
import type { SettingsView, Setup } from './setup.ts'
import { createUserWallets, type UserWallet, type UserWalletOptions, type UserWallets } from './user-wallets.ts'
import { isDeleted } from './users.ts'
import { createUses } from './uses.ts'
import { deleteWallet } from './wallet-deletion.ts'
import { createRevocation } from './wallet-revocation.ts'

const ERROR_STATUS: Record<WalletErrorCode, 400 | 403 | 404 | 409 | 422 | 502> = {
  invalid_request: 400,
  untrusted: 403,
  not_confirmed: 403,
  wallet_revoked: 403,
  request_not_found: 404,
  no_matching_credential: 409,
  unsupported: 422,
  issuer_error: 502,
  verifier_error: 502,
}

const DELETED = { error: 'unauthorized', message: 'This wallet was deleted' }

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
  /** What to do wrong in this request, to test the other side. */
  mistake: z.enum(PRESENTATION_MISTAKES).optional(),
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
  mistake: z.enum([...PRESENTATION_MISTAKES, ...ISSUANCE_MISTAKES]).optional(),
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
/** With `true` it is the log with all secrets and data of the user, as far as that was kept. */
const zLogQuery = z.object({ full: z.enum(['true', 'false']).optional() })
const zSeen = z.object({ ids: z.array(z.string().min(1).max(100)).min(1).max(50) })
/** What `PushSubscription.toJSON()` of a browser returns. */
const zPushSubscription = z.object({
  endpoint: z.string().max(2000),
  keys: z.object({ p256dh: z.string().max(200), auth: z.string().max(100) }),
})

/** Validates the body, and reports what is wrong with it in the format of the other errors. */
const json = <Schema extends z.ZodType>(schema: Schema) =>
  validator('json', (value): z.output<Schema> => {
    const result = schema.safeParse(value)
    if (!result.success) throw new WalletError('invalid_request', z.prettifyError(result.error))
    return result.data
  })

const query = <Schema extends z.ZodType>(schema: Schema) =>
  validator('query', (value): z.output<Schema> => {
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

export interface AppOptions extends UserWalletOptions {
  auth: Auth
  /** Set when something else opens wallets too, see `background.ts`. By default they are made from these options. */
  wallets?: UserWallets
  /** What `auth` does, so that clients don't offer to create a wallet. */
  forbidSignUp?: boolean
  /** Whether this server also asks for deferred credentials when no client is open. */
  background?: boolean
  /** What browsers bind their subscriptions to, when the server can send messages to them. See `web-push.ts`. */
  pushKey?: string
  /** Whether the signer can be used, when it is not this server itself. */
  checkSigner?: () => Promise<boolean>
  /** Who sent a request, as far as that can be believed. `env` is what the server passes to `fetch`. */
  clientAddress?: (request: Request, env: unknown) => string | undefined
  /** Set when an app only lives for one request. */
  limits?: RateLimits
  /** Where the web app reports errors to, if anywhere. */
  sentryDsn?: string
  /** Gets the errors that nobody expected, which clients only see as `server_error`. */
  reportError?: (error: unknown) => void
  /** The commit that the server was built from. Unknown when `COMMIT` wasn't set for the build. */
  commit?: string
}

export function createApp(options: AppOptions) {
  const { db, auth, webUrl, android, allowMistakes } = options
  const { signers, vault, provider, open } = options.wallets ?? createUserWallets(options)
  const checkDatabase = createDatabaseCheck(db)
  const checkWriting = createWriteCheck(db)
  /** By user. What asks at the same time gets the same answer, as reading the lists can take a lot of memory. */
  const statuses = new Map<string, ReturnType<UserWallet['wallet']['credentialStatuses']>>()
  const statusesOf = ({ user, wallet }: Variables) => {
    const running = statuses.get(user.id) ?? wallet.credentialStatuses().finally(() => void statuses.delete(user.id))
    statuses.set(user.id, running)
    return running
  }
  const limits = options.limits ?? createRateLimits()
  const noteUse = createUses(db)
  const headers = Object.entries(securityHeaders(options.sentryDsn))

  type Variables = UserWallet & {
    user: { id: string; name: string }
    sessions: ReturnType<typeof createSessions>
    pushSubscriptions: ReturnType<typeof createPushSubscriptions>
  }
  const takeFrom = (limit: keyof RateLimits, key: string) => {
    const retryAfter = limits[limit](key)
    if (retryAfter !== undefined) throw new TooManyRequestsError(retryAfter)
  }
  /** For what is limited further, as it makes the wallet send requests to others. */
  const limited = (limit: keyof RateLimits) =>
    createMiddleware<{ Variables: Variables }>(async (c, next) => {
      takeFrom(limit, c.var.user.id)
      await next()
    })

  const readLog = ({ user, protocolLog }: Variables, id: string, full: boolean) => {
    if (full) takeFrom('fullLogs', user.id)
    return protocolLog.get(id, { full })
  }

  const withWallet = createMiddleware<{ Variables: Variables }>(async (c, next) => {
    const session = await auth.api.getSession({ headers: c.req.raw.headers })
    if (!session) return c.json({ error: 'unauthorized', message: 'Sign in first' }, 401)
    takeFrom('api', session.user.id)
    if (!(await noteUse(session.user.id))) return c.json(DELETED, 401)
    c.set('user', session.user)
    const device = { db, userId: session.user.id, currentId: session.session.id }
    c.set('sessions', createSessions(device))
    c.set('pushSubscriptions', createPushSubscriptions({ ...device, vault, sessionId: device.currentId }))
    const opened = await open(session.user.id)
    c.set('wallet', opened.wallet)
    c.set('storage', opened.storage)
    c.set('protocolLog', opened.protocolLog)
    c.set('signer', opened.signer)
    c.set('setup', opened.setup)
    await next()
  })

  /** The server only asks issuers and catalogs that the user chose this often. */
  const limitedCatalogs = createMiddleware<{ Variables: Variables }>(async (c, next) => {
    if (c.var.setup.ownCatalogs) takeFrom('background', c.var.user.id)
    await next()
  })
  const trustListViews = ({ isOwnList }: Setup, states: TrustListState[]) =>
    states.map((state) => trustListView(state, isOwnList(state.url)))

  const revocationOf = (userId: string) => createRevocation({ db, webUrl, android, userId })
  /** With when the user revoked the wallet, if they did. */
  const settingsView = async (userId: string, view: SettingsView) => ({
    ...view,
    revokedAt: (await revokedAt(db, userId)) ?? null,
  })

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
    .post('/deferred-credentials/check', async (c) =>
      c.json({ ...(await c.var.wallet.checkDeferred()), background: options.background ?? false })
    )
    .delete('/deferred-credentials/:id', async (c) => {
      await c.var.wallet.cancelDeferred(c.req.param('id'))
      return c.body(null, 204)
    })
    .get('/credentials/statuses', limited('background'), async (c) => c.json(await statusesOf(c.var)))
    .post('/credentials/:id/status/check', limited('requests'), async (c) =>
      c.json({ status: (await c.var.wallet.checkCredentialStatus(c.req.param('id'))) ?? null })
    )
    // Not loaded from the issuer by the browser, as the issuer would then see when a user opens the wallet
    .get('/credentials/:id/image', limited('images'), async (c) => {
      return imageResponse(await c.var.wallet.fetchImage(c.req.param('id'), c.req.query('url') ?? ''))
    })
    .get('/history', async (c) => c.json(await c.var.wallet.listHistory()))
    .delete('/history/:id', async (c) => {
      await c.var.wallet.deleteHistoryEntry(c.req.param('id'))
      return c.body(null, 204)
    })
    .post('/history/seen', json(zSeen), async (c) => {
      await c.var.wallet.markHistorySeen(c.req.valid('json').ids)
      await c.var.pushSubscriptions.clearPending()
      return c.body(null, 204)
    })
    // The browsers that get a message when something happened. Without a key the server can't send any
    .get('/push', async (c) =>
      c.json({ publicKey: options.pushKey ?? null, subscriptions: await c.var.pushSubscriptions.list() })
    )
    .post('/push/subscriptions', limited('requests'), json(zPushSubscription), async (c) => {
      if (!options.pushKey) throw new WalletError('unsupported', 'This server does not send notifications')
      const { endpoint, keys } = c.req.valid('json')
      await c.var.pushSubscriptions.add(endpoint, keys)
      return c.body(null, 204)
    })
    .delete('/push/subscriptions/:id', async (c) => {
      await c.var.pushSubscriptions.delete(c.req.param('id'))
      return c.body(null, 204)
    })
    // Requests that failed before they got an entry in the history
    .get('/protocol-logs', async (c) => c.json(await c.var.protocolLog.listFailed()))
    .get('/protocol-logs/:id', query(zLogQuery), async (c) => {
      const full = c.req.valid('query').full === 'true'
      const log = await readLog(c.var, c.req.param('id'), full)
      return c.json(log, 200, { 'Cache-Control': 'no-store' })
    })
    // For a bug report. A link in the web app downloads it. Without `full` it never has secrets or data of the user
    .get('/protocol-logs/:id/export', query(zLogQuery), async (c) => {
      const full = c.req.valid('query').full === 'true'
      const log = await readLog(c.var, c.req.param('id'), full)
      const warning = full
        ? 'This has secrets and personal data. Only share it with someone who may see them.'
        : undefined
      const content = { wallet: 'Nefolio', commit: options.commit, exportedAt: new Date().toISOString(), warning, log }
      return c.body(JSON.stringify(content, null, 2), 200, {
        'Content-Type': 'application/json',
        'Content-Disposition': `attachment; filename="protocol-log${full ? '-with-personal-data' : ''}.json"`,
        'Cache-Control': 'no-store',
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
    // The same, but what the wallet has stays
    .post('/wallet/revocation', limited('requests'), async (c) => c.json(await revocationOf(c.var.user.id).start()))
    .post('/wallet/revoke', limited('requests'), json(zConfirmed), async (c) => {
      const revokedAt = await revocationOf(c.var.user.id).revoke(c.req.valid('json').confirmation)
      provider.forgetWalletStatusLists()
      return c.json({ revokedAt })
    })
    .get('/settings', async (c) => c.json(await settingsView(c.var.user.id, c.var.setup.view())))
    // Without the passkey: whoever is trusted through a list of the user is shown as such, see docs/protocols.md
    .patch('/settings', limited('requests'), json(zSettingsChange), async (c) =>
      c.json(await settingsView(c.var.user.id, await c.var.setup.change(c.req.valid('json'))))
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
    .get('/requests/:id/image', limited('images'), async (c) =>
      imageResponse(await c.var.wallet.fetchOfferImage(c.req.param('id'), c.req.query('url') ?? ''))
    )
    // The user confirms with a passkey what they are about to share
    .post('/requests/:id/confirmation', json(zSelection), async (c) => {
      const selection = c.req.valid('json')
      checkMistakesAllowed(selection.mistake, allowMistakes)
      const request = await c.var.storage.getRequest(c.req.param('id'))
      if (request?.type !== 'presentation') {
        throw new WalletError('request_not_found', 'The request expired or was already handled')
      }
      return c.json(await c.var.signer.startConfirmation(request, selection))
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
          return c.json(DELETED, 401)
        }
        if (error instanceof WalletError) {
          const { code, message, logId: log, mistake } = error
          return c.json({ error: code, message, log, mistake }, ERROR_STATUS[code])
        }
        if (error instanceof TooManyRequestsError) {
          c.header('Retry-After', String(error.retryAfter))
          return c.json({ error: 'too_many_requests', message: error.message }, 429)
        }
        console.error(loggable(error))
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
        const healthy = (await Promise.all([checkDatabase(), checkWriting(), options.checkSigner?.() ?? true])).every(
          Boolean
        )
        const commit = options.commit?.slice(0, 7) || null
        return c.json({ status: healthy ? 'ok' : 'unavailable', commit }, healthy ? 200 : 503)
      })
      // For what restarts the server when it is unhealthy. That doesn't help when only the signer is down, or the disk is full
      .get('/api/health/live', async (c) => {
        const healthy = await checkDatabase()
        return c.json({ status: healthy ? 'ok' : 'unavailable' }, healthy ? 200 : 503)
      })
      .get('/.well-known/assetlinks.json', (c) => c.json(android?.assetLinks ?? []))
      // For the start page, so without a session
      .get('/api/sign-up', (c) => c.json({ allowed: !options.forbidSignUp }))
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
      .get('/api/wallet-provider/status-list', async (c) => {
        takeFrom('statusList', networkOf(options.clientAddress?.(c.req.raw, c.env) ?? ''))
        return c.body(await provider.statusListJwt(), 200, {
          'Content-Type': 'application/statuslist+jwt',
          'Cache-Control': 'public, max-age=3600',
        })
      })
      .get('/api/wallet-provider/status-lists/:id', async (c) => {
        takeFrom('statusList', networkOf(options.clientAddress?.(c.req.raw, c.env) ?? ''))
        const jwt = await provider.walletStatusListJwt(c.req.param('id'), (id) => revokedEntries(db, id))
        if (!jwt) return c.json({ error: 'not_found', message: 'There is no such status list' }, 404)
        return c.body(jwt, 200, {
          'Content-Type': 'application/statuslist+jwt',
          'Cache-Control': `public, max-age=${WALLET_STATUS_LIST_TTL}`,
        })
      })
      .route('/api', wallet)
  )
}

export type AppType = ReturnType<typeof createApp>
