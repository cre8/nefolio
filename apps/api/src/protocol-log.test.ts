import { createHash } from 'node:crypto'
import type { LogPart } from '@wallet/core'
import { createTestParties, DEFAULT_DCQL_QUERY, MDOC_DCQL_QUERY } from '@wallet/test-parties'
import { eq } from 'drizzle-orm'
import { beforeEach, expect, test } from 'vitest'
import { createApp } from './app.ts'
import type { Auth } from './auth.ts'
import { openDatabase } from './db.ts'
import { createProtocolLog } from './protocol-log.ts'
import { credential, type Database, holderKey, passkey, protocolLog, user } from './schema.ts'
import { createSoftwarePasskey } from './software-passkey.ts'

const DAY_MS = 24 * 60 * 60 * 1000
const COMMIT = '0123456789abcdef0123456789abcdef01234567'

let db: Database
let parties: Awaited<ReturnType<typeof createTestParties>>
let app: ReturnType<typeof createApp>
let alicePasskey: Awaited<ReturnType<typeof createSoftwarePasskey>>
let reported: unknown[]
/** All that went over the network, before the wallet changed anything about it. */
let traffic: string[]
let exchanges: number
/** What a party answers instead. */
let answer: (request: Request) => Response | undefined

beforeEach(async () => {
  db = await openDatabase(':memory:')
  ;[reported, traffic, exchanges] = [[], [], 0]
  answer = () => undefined
  const now = new Date()
  await db
    .insert(user)
    .values(
      ['alice', 'bob'].map((id) => ({ id, name: id, email: `${id}@wallet.invalid`, createdAt: now, updatedAt: now }))
    )
  alicePasskey = await createSoftwarePasskey('alice')
  await db.insert(passkey).values({
    ...{ id: 'alice', userId: 'alice', credentialID: alicePasskey.id, publicKey: alicePasskey.publicKey, counter: 0 },
    ...{ deviceType: 'multiDevice', backedUp: true, transports: 'internal,hybrid' },
  })
  parties = await createTestParties({
    baseUrl: 'https://parties.example',
    trustedWalletProviders: async () => [await (await app.request('/api/wallet-provider/certificate.pem')).text()],
  })
  app = createApp({
    db,
    webUrl: 'https://wallet.example',
    commit: COMMIT,
    trustLists: parties.trustListUrls,
    reportError: (error) => reported.push(error),
    auth: {
      api: {
        getSession: async ({ headers }: { headers: Headers }) => {
          const id = headers.get('x-user')
          return id ? { user: { id, name: id }, session: { id: `${id}-1` } } : null
        },
      },
    } as unknown as Auth,
    fetch: async (url, init) => {
      const request = new Request(String(url), init as RequestInit)
      exchanges++
      traffic.push(request.url, ...[...request.headers.values()], await request.clone().text())
      const response = answer(request) ?? (await parties.app.fetch(request))
      traffic.push(...[...response.headers.values()], await response.clone().text())
      return response
    },
  })
})

const call = async (userId: string | undefined, method: string, path: string, body?: unknown) => {
  const response = await app.request(path, {
    method,
    headers: { ...(userId ? { 'x-user': userId } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  return { status: response.status, body: response.status === 204 ? undefined : await response.json() }
}
const receive = (input: string) => call('alice', 'POST', '/api/requests', { input })
const approve = (id: string, body = {}) => call('alice', 'POST', `/api/requests/${id}/approve`, body)
const share = async (id: string) => {
  const options = await call('alice', 'POST', `/api/requests/${id}/confirmation`, {})
  return approve(id, { confirmation: await alicePasskey.confirm(options.body) })
}
const logOf = async (id: string, userId = 'alice') =>
  (await call(userId, 'GET', `/api/protocol-logs/${id}`)).body as LogPart[]

/** The values of parameters and fields with these names, wherever they are in what was sent. */
const SECRET_FIELDS =
  /\b(access_token|refresh_token|code|pre-authorized_code|tx_code|user_pin|code_verifier|code_challenge|state|issuer_state|request_uri|notification_id|transaction_id)(?:"\s*:\s*"|=)([^"&\s]+)/g

function secretsIn(texts: string[]): string[] {
  const secrets = texts.flatMap((text) => {
    const readable = [text, decodeURIComponent(text.replace(/%(?![\da-f]{2})/gi, ''))]
    return readable.flatMap((text) => [...text.matchAll(SECRET_FIELDS)].map(([, , value = '']) => value))
  })
  // The signatures and the payloads of all JWTs, and the parts of the JWEs
  const parts = texts.flatMap((text) =>
    (text.match(/eyJ[\w-]+(?:\.[\w-]*){2,4}/g) ?? []).flatMap((jwt) => jwt.split('.'))
  )
  const tokens = texts.flatMap((text) => (/^(?:DPoP|Bearer) (.+)$/.exec(text) ?? []).slice(1))
  return [...new Set([...secrets, ...parts, ...tokens])].filter((secret) => secret.length >= 8)
}

const stringsIn = (value: unknown, path = ''): [path: string, text: string][] => {
  if (typeof value === 'string') return [[path, value]]
  if (typeof value !== 'object' || value === null) return []
  return Object.entries(value).flatMap(([name, child]) => [
    [`${path} (name)`, name] as [string, string],
    ...stringsIn(child, `${path}.${Array.isArray(value) ? '' : name}`),
  ])
}

test('stores no secret and no value of a claim, whatever the wallet does', async () => {
  Object.assign(parties.settings, { encryption: 'required', refreshTokens: true, requireWalletAttestation: true })
  const inputs: string[] = []
  const receiveOffer = async (options: Parameters<typeof parties.createOffer>[0]) => {
    const input = parties.createOffer(options)
    inputs.push(input)
    return (await receive(input)).body.id as string
  }

  // Receiving, both formats
  for (const configurationId of ['pid', 'pid-mdoc', 'pid-attested'] as const) {
    const id = await receiveOffer({ configurationId, txCode: '83516274' })
    expect(await approve(id, { txCode: '62748351' })).toMatchObject({ status: 502, body: { log: id } })
    expect(await approve(id, { txCode: '83516274' })).toMatchObject({ status: 200 })
  }
  // A sign-in at the issuer
  const signIn = await receiveOffer({ grant: 'authorization_code' })
  const callback = await parties.signIn((await approve(signIn)).body.url)
  inputs.push(callback)
  expect(await call('alice', 'POST', '/api/authorization-responses', { url: callback })).toMatchObject({ status: 200 })
  // Later
  const before = await db.select().from(credential)
  for (const { id } of before) {
    expect(await call('alice', 'POST', `/api/credentials/${id}/renew`)).toMatchObject({ status: 200 })
  }
  // A credential that takes longer
  const deferred = await approve(await receiveOffer({ deferSeconds: 3600 }))
  expect(deferred.body.deferred).toHaveLength(1)
  await call('alice', 'POST', '/api/deferred-credentials/check')

  // Presenting
  for (const responseMode of ['direct_post', 'direct_post.jwt'] as const) {
    for (const dcqlQuery of [DEFAULT_DCQL_QUERY, MDOC_DCQL_QUERY]) {
      for (const signed of [true, false]) {
        const { id, url } = parties.createPresentationRequest({ responseMode, dcqlQuery, signed })
        inputs.push(url)
        expect(await share((await receive(url)).body.id)).toMatchObject({ status: 200 })
        expect(parties.outcome(id)).toMatchObject({ status: 'verified' })
      }
    }
  }
  // Over the Digital Credentials API
  const origin = 'https://parties.example'
  const { request } = await parties.createDcApiRequest()
  const website = await call('alice', 'POST', '/api/requests/dc-api', { ...request, origin })
  const { body } = await share(website.body.id)
  expect(body.response).toBeDefined()

  const rows = await db.select().from(protocolLog)
  const stored = JSON.stringify(rows)
  const flows = new Set(rows.map(({ data }) => `${data.flow} ${data.action}`))
  expect([...flows].sort()).toEqual([
    ...['offer approve', 'offer complete', 'offer receive'],
    ...['presentation approve', 'presentation receive', 'renewal renew'],
  ])

  const credentials = await db.select().from(credential)
  const keys = await db.select().from(holderKey)
  const secrets = [
    ...secretsIn([...traffic, ...inputs, JSON.stringify(body)]),
    // What was in the encrypted messages
    ...[...before, ...credentials].flatMap(({ data }) => [
      ...data.copies.map(({ encoded }) => encoded),
      ...data.copies.flatMap(({ encoded }) => encoded.split(/[.~]/).filter((part) => part.length > 8)),
    ]),
    ...stringsIn(keys.map(({ privateJwk }) => privateJwk))
      .filter(([path]) => path.endsWith('.d'))
      .map(([, d]) => d),
    ...['83516274', '62748351'],
  ]
  // The test itself has to find them
  expect(secrets.length).toBeGreaterThan(200)
  expect(secrets.filter((secret) => stored.includes(secret))).toEqual([])
  const digests = secrets.map((secret) => createHash('sha256').update(secret).digest('base64url'))
  expect(digests.filter((digest) => stored.includes(digest))).toEqual([])

  for (const claim of ['Erika', 'Mustermann', '1984-08-12', 'iVBOR']) expect(stored).not.toContain(claim)
  const strings = rows.flatMap(({ data }) => stringsIn(data))
  // Where a party is registered is not about the user
  expect(strings.filter(([path, text]) => text === 'DE' && !path.endsWith('_info..data.payload.country'))).toEqual([])
  // How a token starts. A public key or a nonce can have it in the middle
  expect(stored).not.toMatch(/(?<![\w-])eyJ/)
  // Whatever still looks like a token is a public key or a nonce
  const unknown = strings.filter(
    ([path, text]) =>
      /[\w-]{20,}/.test(text) &&
      /\d/.test(text) &&
      /[A-Z]/.test(text) &&
      !/\.(x|y|n|nonce|c_nonce|challenge|attestation_challenge|kid|oauth-client-attestation-challenge)$/.test(path)
  )
  expect(unknown).toEqual([])

  // But it says what a developer needs
  for (const name of ['given_name', 'birth_date', 'eu.europa.ec.eudi.pid.1', 'dpop+jwt', 'key-attestation', 'JWE']) {
    expect(stored).toContain(name)
  }
  expect(exchanges).toBeGreaterThan(40)
  expect(reported).toEqual([])
})

test('hides what an issuer repeats in an error or a URL', async () => {
  const { id } = (await receive(parties.createOffer())).body
  answer = (request) => {
    if (!request.url.endsWith('/credential')) return undefined
    const token = request.headers.get('authorization')?.split(' ')[1]
    return Response.json(
      {
        error: 'invalid_token',
        error_description: `The token ${token} is wrong`,
        debug: { token },
        [String(token)]: 1,
      },
      { status: 401, headers: { 'WWW-Authenticate': `DPoP error="invalid_token", error_description="${token}"` } }
    )
  }
  expect(await approve(id)).toMatchObject({ status: 502, body: { log: id } })
  const stored = JSON.stringify(await db.select().from(protocolLog))
  const tokens = secretsIn(traffic)
  expect(tokens.length).toBeGreaterThan(5)
  expect(tokens.filter((token) => stored.includes(token))).toEqual([])
  expect(stored).toContain('The token [hidden] is wrong')
})

test('shows why a request failed that has no entry in the history', async () => {
  const failed = await receive('openid4vp://?client_id=x509_san_dns:a.example&request_uri=https://parties.example/none')
  expect(failed).toMatchObject({ status: 400, body: { error: 'invalid_request', log: expect.any(String) } })
  const id = failed.body.log
  expect(await call('alice', 'GET', '/api/protocol-logs')).toMatchObject({
    body: [{ id, flow: 'presentation', party: 'x509_san_dns:a.example', message: failed.body.message }],
  })
  expect(await logOf(id)).toMatchObject([
    { action: 'receive', steps: [{ type: 'received' }, { type: 'exchange', status: 404 }, { type: 'error' }] },
  ])
  expect(reported).toEqual([])

  const response = await app.request(`/api/protocol-logs/${id}/export`, { headers: { 'x-user': 'alice' } })
  expect(response.headers.get('content-disposition')).toContain('attachment')
  expect(await response.json()).toMatchObject({ commit: COMMIT, log: await logOf(id) })

  expect(await call('alice', 'DELETE', `/api/protocol-logs/${id}`)).toMatchObject({ status: 204 })
  expect((await call('alice', 'GET', '/api/protocol-logs')).body).toEqual([])
})

test('does not list a failure that is in the history', async () => {
  const { id } = (await receive(parties.createOffer({ txCode: '83516274' }))).body
  expect((await approve(id, { txCode: '1111' })).status).toBe(502)
  expect((await call('alice', 'GET', '/api/protocol-logs')).body).toEqual([])
  expect(await logOf(id)).toHaveLength(2)

  await call('alice', 'DELETE', `/api/history/${id}`)
  expect(await db.select().from(protocolLog)).toEqual([])
})

test('keeps the logs of users apart, and deletes them with the user', async () => {
  const failed = await receive('openid4vp://?client_id=a')
  const id = failed.body.log
  for (const path of ['/api/protocol-logs', `/api/protocol-logs/${id}`, `/api/protocol-logs/${id}/export`]) {
    expect(await call(undefined, 'GET', path)).toMatchObject({ status: 401 })
  }
  expect((await call('bob', 'GET', '/api/protocol-logs')).body).toEqual([])
  expect(await logOf(id, 'bob')).toEqual([])
  expect((await call('bob', 'GET', `/api/protocol-logs/${id}/export`)).body.log).toEqual([])
  await call('bob', 'DELETE', `/api/protocol-logs/${id}`)
  await call('bob', 'DELETE', `/api/history/${id}`)
  expect(await logOf(id)).toHaveLength(1)

  await db.delete(user).where(eq(user.id, 'alice'))
  expect(await db.select().from(protocolLog)).toEqual([])
})

const part = (createdAt = Date.now(), text = ''): LogPart => ({
  ...{ createdAt, flow: 'offer', action: 'receive' },
  steps: [{ type: 'received', at: createdAt, data: text }],
})

test('deletes logs after seven days, also of others', async () => {
  const [alice, bob] = [createProtocolLog(db, 'alice'), createProtocolLog(db, 'bob')]
  await alice.add('old', part(Date.now() - 8 * DAY_MS))
  expect(await alice.get('old')).toEqual([])
  await alice.add('recent', part(Date.now() - 6 * DAY_MS))
  await bob.add('new', part())
  expect((await db.select().from(protocolLog)).map(({ logId }) => logId)).toEqual(['recent', 'new'])
})

test('drops the oldest logs of a user who has too many', async () => {
  const [alice, bob] = [createProtocolLog(db, 'alice'), createProtocolLog(db, 'bob')]
  await bob.add('other', part())
  for (const id of ['1', '2', '3', '4', '5']) await alice.add(id, part(Date.now(), 'x'.repeat(1_000_000)))
  expect((await db.select().from(protocolLog)).map(({ logId }) => logId)).toEqual(['other', '3', '4', '5'])
})
