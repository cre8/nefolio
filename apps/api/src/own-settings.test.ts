import { setGlobalConfig } from '@wallet/core'
import { createTestParties } from '@wallet/test-parties'
import { eq, sql } from 'drizzle-orm'
import { generateKeyPair } from 'jose'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createAuthority } from '../../../packages/test-parties/src/certificate.ts'
import { type AppOptions, createApp } from './app.ts'
import type { Auth } from './auth.ts'
import { type CatalogCache, parseCatalogs } from './catalog.ts'
import { openDatabase } from './db.ts'
import { createOwnListCache, createOwnTrust, createTurns } from './own-lists.ts'
import { checkSettings, PRESETS } from './own-settings.ts'
import { createRateLimits } from './rate-limits.ts'
import { credential, type Database, trustList, user, walletSettings } from './schema.ts'

type User = 'alice' | 'bob'
type Parties = Awaited<ReturnType<typeof createTestParties>>

let db: Database
/** Those that the server trusts, and others that only a user can trust. */
let known: Parties
let other: Parties
let requested: string[]
/** What is served instead of what the parties have. */
let served: Record<string, () => Response | Promise<Response>>
let options: Partial<AppOptions>
let catalogCache: CatalogCache
let limits: ReturnType<typeof createRateLimits>

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  db = await openDatabase(':memory:')
  const now = new Date()
  await db
    .insert(user)
    .values(
      ['alice', 'bob'].map((id) => ({ id, name: id, email: `${id}@wallet.invalid`, createdAt: now, updatedAt: now }))
    )
  known = await createTestParties({
    baseUrl: 'https://known.example',
    trustedWalletProviders: async () => [
      await (await createServer().request('/api/wallet-provider/certificate.pem')).text(),
    ],
  })
  other = await createTestParties({ baseUrl: 'https://other.example' })
  requested = []
  served = {}
  options = {}
  catalogCache = new Map()
  limits = createRateLimits()
})
afterEach(() => {
  setGlobalConfig({ allowInsecureUrls: false })
  vi.useRealTimers()
  vi.restoreAllMocks()
})

/** A new app each time, as on Cloudflare. It only has the database, the limits and the cache of the catalogs in common. */
const createServer = () =>
  createApp({
    ...{ db, limits, catalogCache, webUrl: 'https://wallet.example', trustLists: known.trustListUrls },
    auth: {
      api: {
        getSession: async ({ headers }: { headers: Headers }) => {
          const id = headers.get('x-user')
          return id ? { user: { id, name: id }, session: { id } } : null
        },
      },
    } as unknown as Auth,
    fetch: async (url, init) => {
      const request = new Request(String(url), init as RequestInit)
      requested.push(request.url)
      const respond = served[request.url]
      if (respond) return respond()
      return (request.url.startsWith('https://other.example') ? other : known).app.fetch(request)
    },
    ...options,
  })

const call = async (userId: User | undefined, method: string, path: string, body?: unknown) => {
  const response = await createServer().request(`/api${path}`, {
    method,
    headers: { ...(userId && { 'x-user': userId }), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  return { status: response.status, body: response.status === 204 ? undefined : await response.json() }
}
const change = async (userId: User, settings: object) => {
  const result = await call(userId, 'PATCH', '/settings', settings)
  expect(result).toMatchObject({ status: 200 })
  return result.body
}
const ask = (userId: User, parties: Parties) =>
  call(userId, 'POST', '/requests', { input: parties.createPresentationRequest({ signed: true }).url })
const trustOf = async (userId: User, parties: Parties) => (await ask(userId, parties)).body.verifier.trust
const sharedRows = () => db.select().from(trustList).where(sql`${trustList.url} not like 'own:%'`)
const add = (...sources: string[]) => ({ trustLists: { mode: 'add', sources } })
const only = (...sources: string[]) => ({ trustLists: { mode: 'replace', sources } })

test('are those of the server until a user changes them, and again after a reset', async () => {
  options = { clientId: 'server-client', requireTrustedVerifiers: true, catalogs: parseCatalogs(undefined) }
  expect(await call(undefined, 'GET', '/settings')).toMatchObject({ status: 401 })
  const { body: before } = await call('alice', 'GET', '/settings')
  expect(before).toMatchObject({
    allowed: true,
    server: {
      trustLists: known.trustListUrls,
      requireTrustedVerifiers: true,
      clientId: 'server-client',
      catalogs: ['EUDI playground'],
    },
    own: {},
    changes: [],
  })

  const own = await change('alice', { requireTrustedVerifiers: false, clientId: ' mine ' })
  expect(own.own).toEqual({ requireTrustedVerifiers: false, clientId: 'mine' })
  expect(own.changes).toEqual(['Verifiers that are not trusted are up to you', 'Client ID mine'])
  // Only what is in the change
  expect((await change('alice', only('none'))).own).toEqual({
    ...{ requireTrustedVerifiers: false, clientId: 'mine' },
    trustLists: { mode: 'replace', sources: [] },
  })
  expect((await call('bob', 'GET', '/settings')).body).toEqual(before)

  const reset = { trustLists: null, requireTrustedVerifiers: null, clientId: null, catalogs: null }
  expect(await change('alice', reset)).toEqual(before)
  expect((await call('alice', 'GET', '/settings')).body).toEqual(before)
})

test('of one user decide whom that user trusts, and nobody else', async () => {
  await change('alice', add(...other.trustListUrls))
  expect(await trustOf('alice', other)).toMatchObject({
    trusted: true,
    reason: expect.stringMatching(/^On your own trust list/),
  })
  expect(await trustOf('alice', known)).toMatchObject({
    trusted: true,
    reason: expect.stringMatching(/^On the trust list/),
  })
  expect(await trustOf('bob', other)).toMatchObject({ trusted: false })
  expect(await trustOf('bob', known)).toMatchObject({ trusted: true })

  await change('alice', only(...other.trustListUrls))
  expect(await trustOf('alice', known)).toMatchObject({ trusted: false })
  expect(await trustOf('alice', other)).toMatchObject({ trusted: true })
  await change('alice', only('none'))
  expect(await trustOf('alice', other)).toMatchObject({ trusted: false })
  expect(await trustOf('bob', known)).toMatchObject({ trusted: true })
})

test('of one user decide whether verifiers are refused', async () => {
  await change('alice', { requireTrustedVerifiers: true })
  expect(await ask('alice', other)).toMatchObject({ status: 403, body: { error: 'untrusted' } })
  expect(await ask('bob', other)).toMatchObject({ status: 201 })

  options = { requireTrustedVerifiers: true }
  await change('alice', { requireTrustedVerifiers: false })
  expect(await ask('alice', other)).toMatchObject({ status: 201 })
  expect(await ask('bob', other)).toMatchObject({ status: 403 })
})

test('are ignored and can not be changed when the server forbids it', async () => {
  await change('alice', { ...only(...other.trustListUrls), requireTrustedVerifiers: false, clientId: 'mine' })
  options = { forbidOwnSettings: true, requireTrustedVerifiers: true }
  expect((await call('alice', 'GET', '/settings')).body).toMatchObject({ allowed: false, own: {}, changes: [] })
  expect(await call('alice', 'PATCH', '/settings', { clientId: 'mine' })).toMatchObject({ status: 422 })
  expect(await ask('alice', other)).toMatchObject({ status: 403 })
  expect(await trustOf('alice', known)).toMatchObject({ reason: expect.stringMatching(/^On the trust list/) })
})

test.each([
  [add('http://lists.example/a.jwt'), 'start with https'],
  // Keys of the cache, and not addresses
  [add('crl:https://ca.example/root.crl'), 'start with https'],
  [add('status:https://known.example/issuer/status-list'), 'start with https'],
  [add('own:bob:https://known.example/trust/pid.jwt'), 'start with https'],
  [add('file:///etc/passwd'), 'start with https'],
  [add('https://user:secret@lists.example/a.jwt'), 'password'],
  [add('other=https://lists.example/a.pem'), 'not an address'],
  [add('https://lists.example/a.jwt https://lists.example/b.jwt'), 'not an address'],
  [add('https://lists.example/a.jwt#sha256=abc'), 'Not a SHA-256 fingerprint'],
  [add('https://lists.example/a.jwt#sha255=abc'), '#sha256=<fingerprint>'],
  [add(`https://lists.example/${'a'.repeat(2000)}`), 'more than 2000 characters'],
  [add(), 'Enter the address'],
  [add('none'), `'none' can only be used alone`],
  [only('none', 'https://lists.example/a.jwt'), `'none' can only be used alone`],
  [add(...Array.from({ length: 11 }, (_, index) => `https://lists.example/${index}`)), 'up to 10 trust lists'],
  [
    { catalogs: { mode: 'add', sources: [1, 2, 3, 4].map((index) => `https://lists.example/${index}`) } },
    'up to 3 catalogs',
  ],
  [{ catalogs: { mode: 'add', sources: ['http://lists.example'] } }, 'start with https'],
  [{ clientId: '' }, '1 to 200 characters'],
  [{ clientId: 'ünicode' }, '1 to 200 characters'],
  [{ clientId: 'a\nb' }, '1 to 200 characters'],
  [{ webUrl: 'https://evil.example' }, 'webUrl'],
])('refuses %j', async (settings, message) => {
  expect(await call('alice', 'PATCH', '/settings', settings)).toMatchObject({
    status: 400,
    body: { message: expect.stringContaining(message) },
  })
  expect(await db.select().from(walletSettings)).toEqual([])
})

test('support a role, a fingerprint, and http when the server allows it', async () => {
  const root = 'https://other.example/root.pem'
  served[root] = () =>
    new Response(`-----BEGIN CERTIFICATE-----\n${other.authorities.access.certificate}\n-----END CERTIFICATE-----`)
  await change('alice', only(`access=${root}`))
  expect(await trustOf('alice', other)).toMatchObject({ trusted: true })
  await change('alice', only(`access=${root}#sha256=${'0'.repeat(64)}`))
  expect(await trustOf('alice', other)).toMatchObject({ trusted: false })
  expect((await call('alice', 'GET', '/trust-lists')).body).toMatchObject([
    { own: true, error: expect.stringContaining('not the expected one') },
  ])
  setGlobalConfig({ allowInsecureUrls: true })
  await change('alice', only('http://lists.example/a.jwt'))
})

test('say when a list can not be loaded, and load it again after a change', async () => {
  const url = 'https://own.example/list.jwt'
  served[url] = () => new Response(null, { status: 404 })
  await change('alice', add(url))
  const states = (await call('alice', 'GET', '/trust-lists')).body
  expect(states).toHaveLength(4)
  expect(states[0]).toMatchObject({ own: false, list: { role: 'pid' } })
  expect(states[3]).toMatchObject({ url, own: true, error: 'The server returned status 404' })
  expect((await call('bob', 'GET', '/trust-lists')).body).toHaveLength(3)
  // Its address can have a secret
  expect(console.warn).not.toHaveBeenCalled()

  served[url] = async () => other.app.request('/trust/access.jwt')
  await change('alice', add(url))
  const [, , , loaded] = (await call('alice', 'GET', '/trust-lists')).body
  expect(loaded).toMatchObject({ url, own: true, list: { role: 'access' } })
  expect(loaded.error).toBeUndefined()
})

test('leave what is cached for the server alone', async () => {
  await call('bob', 'GET', '/trust-lists')
  const crl = { url: 'crl:https://ca.example/root.crl', checkedAt: Date.now(), crl: 'AAAA' }
  await db.insert(trustList).values({ url: crl.url, state: crl })
  const before = await sharedRows()
  const [pid = '', access = ''] = known.trustListUrls

  // The lists of the server, but as those of the user, and with another signer or role
  for (const url of known.trustListUrls) served[url] = () => new Response('x'.repeat(600 * 1024))
  await change('alice', only(pid, `${access}#sha256=${'0'.repeat(64)}`, `access=${pid}`))
  await ask('alice', known)
  const states = (await call('alice', 'GET', '/trust-lists')).body
  expect(states.map(({ error }: { error?: string }) => error)).toEqual(Array(3).fill(expect.any(String)))
  await createOwnListCache(db, 'alice').put({ ...crl, crl: undefined, error: 'Offline' })

  expect(await sharedRows()).toEqual(before)
  expect(await createOwnListCache(db, 'bob').get(crl.url)).toBeUndefined()
  expect(await trustOf('bob', known)).toMatchObject({ trusted: true })
  // Those that are left of the server are still the shared ones, also when the user names them once more
  await change('alice', add(pid))
  expect(await trustOf('alice', known)).toMatchObject({ trusted: true })
  expect((await call('alice', 'GET', '/trust-lists')).body).toHaveLength(3)
})

test('do not change who is on a list that a verifier names', async () => {
  const [pid = ''] = known.trustListUrls
  for (const userId of ['alice', 'bob'] as const) {
    const offer = await call(userId, 'POST', '/requests', { input: known.createOffer() })
    await call(userId, 'POST', `/requests/${offer.body.id}/approve`, {})
  }
  const satisfiable = async (userId: User) => {
    const query = {
      credentials: [
        {
          ...{ id: 'pid', format: 'dc+sd-jwt', meta: { vct_values: ['urn:eudi:pid:1'] } },
          ...{ claims: [{ path: ['given_name'] }], trusted_authorities: [{ type: 'etsi_tl', values: [pid] }] },
        },
      ],
    }
    const { url } = known.createPresentationRequest({ dcqlQuery: query })
    return (await call(userId, 'POST', '/requests', { input: url })).body.satisfiable
  }
  await change('alice', add(`${pid}#sha256=${'0'.repeat(64)}`))
  expect(await satisfiable('alice')).toBe(false)
  expect(await satisfiable('bob')).toBe(true)
})

test('keep a limited number of lists for a user', async () => {
  const [alice, bob] = [createOwnListCache(db, 'alice'), createOwnListCache(db, 'bob')]
  await bob.put({ url: 'https://lists.example/bob', checkedAt: Date.now() })
  for (let index = 0; index < 45; index++) {
    await alice.put({ url: `https://lists.example/${index}`, checkedAt: Date.now() })
  }
  expect(await db.select().from(trustList)).toHaveLength(41)
  expect(await alice.get('https://lists.example/4')).toBeUndefined()
  expect(await alice.get('https://lists.example/5')).toMatchObject({ url: 'https://lists.example/5' })
  await alice.clear()
  expect(await db.select().from(trustList)).toHaveLength(1)
  expect(await bob.get('https://lists.example/bob')).toBeDefined()
})

test('keep a limited number of lists for all users together', async () => {
  const row = (index: number) => ({
    url: `own:user${index}:https://lists.example`,
    state: { url: '', checkedAt: Date.now() },
  })
  for (let from = 0; from < 400; from += 50) {
    await db.insert(trustList).values(Array.from({ length: 50 }, (_, index) => row(from + index)))
  }
  await createOwnListCache(db, 'alice').put({ url: 'https://lists.example', checkedAt: Date.now() })
  const urls = (await db.select().from(trustList)).map(({ url }) => url)
  expect(urls).toHaveLength(400)
  expect(urls).not.toContain(row(0).url)
  expect(urls).toContain('own:alice:https://lists.example')
})

test('show the trust in the issuers of a catalog only to the user who trusts them', async () => {
  const url = 'https://catalog.example/catalog.json'
  const issuer = 'https://other.example/issuer'
  served[url] = () => Response.json({ name: 'Test', credentials: [{ issuer, configurationId: 'pid' }] })
  options = { catalogs: parseCatalogs(url) }
  await change('alice', add(...other.trustListUrls))
  const trustIn = async (userId: User) =>
    (await call(userId, 'GET', '/catalogs')).body[0].credentials[0].issuer.trust.trusted
  expect([await trustIn('alice'), await trustIn('bob'), await trustIn('alice')]).toEqual([true, false, true])
  await change('alice', { trustLists: null })
  expect(await trustIn('alice')).toBe(false)
})

test('have catalogs of the user, with limits for them', async () => {
  const server = 'https://catalog.example/server.json'
  const mine = 'https://catalog.example/mine.json'
  const issuer = 'https://known.example/issuer'
  served[server] = () => Response.json({ name: 'Server', credentials: [{ issuer, configurationId: 'pid' }] })
  served[mine] = () => Response.json({ name: 'Mine', credentials: [{ issuer, configurationId: 'pid-mdoc' }] })
  options = { catalogs: parseCatalogs(server) }
  const namesFor = async (userId: User) =>
    (await call(userId, 'GET', '/catalogs')).body.map(({ name }: { name: string }) => name)

  await change('alice', { catalogs: { mode: 'add', sources: [mine] } })
  expect(await namesFor('alice')).toEqual(['Server', 'Mine'])
  expect(await namesFor('bob')).toEqual(['Server'])
  await change('alice', { catalogs: { mode: 'replace', sources: ['none'] } })
  expect(await namesFor('alice')).toEqual([])

  const errorOf = async (respond: () => Response) => {
    served[mine] = respond
    await change('alice', { catalogs: { mode: 'replace', sources: [mine] } })
    return (await call('alice', 'GET', '/catalogs')).body[0].error
  }
  const many = (count: number, issuerOf: (index: number) => string) => () =>
    Response.json({
      name: 'Mine',
      credentials: Array.from({ length: count }, (_, index) => ({ issuer: issuerOf(index), configurationId: 'pid' })),
    })
  expect(await errorOf(() => new Response(null, { status: 404 }))).toContain('answered with 404')
  expect(await errorOf(() => Response.json({ name: 'Mine' }))).toContain(`not valid at 'credentials'`)
  expect(await errorOf(many(51, () => issuer))).toContain('more than 50 credentials')
  expect(await errorOf(many(11, (index) => `https://known.example/${index}`))).toContain('more than 10 issuers')
  expect(await errorOf(() => new Response('x'.repeat(300 * 1024)))).toContain('larger than 256 KB')

  // An image must not make the server ask for it again and again
  const count = requested.length
  await call('alice', 'GET', '/catalogs').then(() => call('alice', 'GET', '/catalogs'))
  expect(requested).toHaveLength(count)
})

test('do not make the server ask any number of issuers', async () => {
  const sources = [1, 2, 3].map((index) => `https://catalog.example/${index}.json`)
  for (const url of sources) {
    const credentials = Array.from({ length: 10 }, (_, index) => ({
      ...{ issuer: `https://known.example/${url.at(-6)}/${index}`, configurationId: 'pid' },
    }))
    served[url] = () => Response.json({ name: 'Mine', credentials })
  }
  // Each change makes the server ask all of them again
  const statuses = []
  for (let count = 0; count < 12; count++) {
    await change('alice', { catalogs: { mode: 'replace', sources } })
    statuses.push((await call('alice', 'GET', '/catalogs')).status)
  }
  expect(statuses.slice(0, 9)).toEqual(Array(9).fill(200))
  expect(statuses.at(-1)).toBe(429)
  expect(await call('bob', 'GET', '/catalogs')).toMatchObject({ status: 200 })
})

test('keep the addresses of own catalogs out of the log of the server', async () => {
  const url = 'https://known.example/nothing.json?token=secret'
  await change('alice', { catalogs: { mode: 'replace', sources: [url] } })
  expect((await call('alice', 'GET', '/catalogs')).body[0].error).toContain('answered with 404')
  expect(console.warn).not.toHaveBeenCalled()
})

test('keep a limited number of issuers and catalogs in memory', async () => {
  catalogCache.set('catalog https://server.example', { value: {}, expiresAt: Date.now() + 1000 })
  for (let index = 0; index < 120; index++) {
    catalogCache.set(`own bob 1 issuer ${index}`, { value: {}, expiresAt: Date.now() + 1000 })
  }
  await change('alice', { catalogs: { mode: 'add', sources: ['https://known.example/nothing.json'] } })
  await call('alice', 'GET', '/catalogs')
  expect([...catalogCache.keys()].filter((key) => key.startsWith('own '))).toHaveLength(100)
  expect(catalogCache.has('catalog https://server.example')).toBe(true)
})

test('keep the client ID that a credential was received with', async () => {
  known.settings.refreshTokens = true
  options = { clientId: 'server-client' }
  const receive = async () => {
    const offer = await call('alice', 'POST', '/requests', { input: known.createOffer() })
    return (await call('alice', 'POST', `/requests/${offer.body.id}/approve`, {})).body.credentials[0].id as string
  }
  const clientIdOf = async (id: string) =>
    (await db.select().from(credential).where(eq(credential.id, id)))[0]?.data.refresh?.clientId
  const first = await receive()
  // One from before the wallet kept it
  await db.update(credential).set({ data: sql`json_remove(${credential.data}, '$.refresh.clientId')` })
  expect(await clientIdOf(first)).toBeUndefined()

  await change('alice', { clientId: 'mine' })
  const second = await receive()
  await change('alice', { clientId: 'another' })
  for (const id of [first, second]) {
    expect(await call('alice', 'POST', `/credentials/${id}/renew`)).toMatchObject({ status: 200 })
  }
  expect([await clientIdOf(first), await clientIdOf(second)]).toEqual(['server-client', 'mine'])
})

test('are in the protocol log, without the addresses', async () => {
  const [, access = ''] = other.trustListUrls
  await change('alice', { ...only(`${access}?token=secret`), clientId: 'mine' })
  const { body } = await ask('alice', other)
  const log = (await call('alice', 'GET', `/protocol-logs/${body.id}`)).body
  expect(log[0].setup).toEqual(['Only 1 trust list of your own', 'Client ID mine'])
  expect(JSON.stringify(log)).not.toContain('token=secret')

  const { body: usual } = await ask('bob', known)
  expect((await call('bob', 'GET', `/protocol-logs/${usual.id}`)).body[0]).not.toHaveProperty('setup')
})

test('can only be changed as often as the server allows', async () => {
  const statuses = []
  for (let count = 0; count < 65; count++) {
    statuses.push((await call('alice', 'PATCH', '/settings', { clientId: 'mine' })).status)
  }
  expect(statuses.slice(0, 60)).toEqual(Array(60).fill(200))
  expect(statuses.at(-1)).toBe(429)
  expect(await call('bob', 'PATCH', '/settings', { clientId: 'mine' })).toMatchObject({ status: 200 })
})

test('check one party at a time for each user, as filled lists make that slow', async () => {
  const running: Record<string, number> = { alice: 0, bob: 0 }
  let most = 0
  let together = false
  const inTurn = createTurns()
  const evaluate = (userId: User, path: string) =>
    createOwnTrust({
      ...{ db, userId, inTurn, serverLists: [], ownLists: [`access=https://own.example/${path}`] },
      fetch: async () => {
        most = Math.max(most, ++(running[userId] as number))
        together ||= Object.values(running).every((count) => count > 0)
        await new Promise((resolve) => setTimeout(resolve, 20))
        running[userId] = (running[userId] as number) - 1
        throw new Error('Offline')
      },
    }).evaluate({ role: 'access', x5c: ['not a certificate'] })
  const all = [evaluate('alice', 'a'), evaluate('alice', 'b'), evaluate('alice', 'c'), evaluate('bob', 'a')]
  expect(await Promise.all(all)).toMatchObject(all.map(() => ({ trusted: false })))
  expect(most).toBe(1)
  expect(together).toBe(true)
})

test('are deleted with the user', async () => {
  await change('alice', { clientId: 'mine' })
  await db.delete(user).where(eq(user.id, 'alice'))
  expect(await db.select().from(walletSettings)).toEqual([])
})

test('allow a larger revocation list for the lists of a preset than for others of a user', async () => {
  const [source = ''] = PRESETS[0]?.change.trustLists?.sources.filter((source) => source.startsWith('access=')) ?? []
  const own = 'access=https://own.example/root.pem'
  const crlUrl = 'https://ca.example/access.crl'
  const authority = await createAuthority('C=DE, O=Test Access, CN=Test CA', { crlUrls: [crlUrl] })
  const { publicKey } = await generateKeyPair('ES256')
  const revoked = await Promise.all([...Array(900)].map(() => authority.issue(publicKey, 'CN=Another Party')))
  const crl = await authority.revocationList({ revoked })
  expect(crl.length).toBeGreaterThan(32 * 1024)
  const x5c = [await authority.issue(publicKey, 'CN=Test Party')]
  const reasonWith = async (list: string) => {
    await createOwnListCache(db, 'alice').clear()
    const trust = createOwnTrust({
      ...{ db, userId: 'alice', serverLists: [], ownLists: [list], inTurn: createTurns() },
      fetch: async (url) =>
        new Response(
          String(url) === crlUrl
            ? (crl as BodyInit)
            : `-----BEGIN CERTIFICATE-----\n${authority.certificate}\n-----END CERTIFICATE-----`
        ),
    })
    const { trusted, reason } = await trust.evaluate({ role: 'access', x5c })
    expect(trusted).toBe(true)
    return reason
  }
  expect(await reasonWith(source)).not.toContain('could not be checked')
  expect(await reasonWith(own)).toContain('could not be checked')
})

test('have presets that are valid', () => {
  for (const { change } of PRESETS) expect(checkSettings(change)).toEqual(change)
})

test('turns off the full log when an app resets the settings that does not know it', async () => {
  await change('alice', { fullLog: true, clientId: 'mine' })
  expect((await change('alice', { clientId: null })).own).toEqual({ fullLog: true })
  const older = { trustLists: null, requireTrustedVerifiers: null, clientId: null, catalogs: null }
  expect((await change('alice', older)).own).toEqual({})
})
