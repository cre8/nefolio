import { inflateSync } from 'node:zlib'
import { createTestParties, type OfferOptions } from '@wallet/test-parties'
import { eq, isNull, sql } from 'drizzle-orm'
import { decodeJwt } from 'jose'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { createApp } from './app.ts'
import { revokedEntries, revokeWallet, takeStatus } from './attestation-status.ts'
import { createAuth } from './auth.ts'
import { openDatabase } from './db.ts'
import { deleteExpiredRows } from './expired-rows.ts'
import { createRemoteSigners } from './remote-signer.ts'
import { attestationStatus, type Database, passkey, user } from './schema.ts'
import { createSignerApp } from './signer-app.ts'
import { createSoftwarePasskey } from './software-passkey.ts'
import { deleteUnusedWallet, deleteUserData } from './wallet-deletion.ts'

const origin = 'https://wallet.example'
const lists = `${origin}/api/wallet-provider/status-lists`
const notConfirmed = { status: 403, body: { error: 'not_confirmed' } }
const revoked = { status: 403, body: { error: 'wallet_revoked' } }
const DAY_MS = 24 * 60 * 60 * 1000

let db: Database
let app: ReturnType<typeof createApp>
let parties: Awaited<ReturnType<typeof createTestParties>>
let reported: unknown[]
/** What the wallet asked the parties for, and what runs before it gets the answer. */
let requested: string[]
let onAnswer: ((url: string) => Promise<void>) | undefined

async function start(separate = false) {
  db = await openDatabase(':memory:')
  reported = []
  requested = []
  onAnswer = undefined
  const token = 't'.repeat(32)
  const signer = createSignerApp({
    ...{ db: await openDatabase(':memory:'), token, keyEncryptionSecret: 'k'.repeat(32), webUrl: origin },
  })
  const remote = createRemoteSigners({
    ...{ db, webUrl: origin, url: 'http://signer', token },
    fetch: (request) => signer.fetch(request),
  })
  parties = await createTestParties({
    baseUrl: 'https://parties.example',
    trustedWalletProviders: async () => [await (await app.request('/api/wallet-provider/certificate.pem')).text()],
    loadStatusList: async (uri) => (await app.request(uri)).text(),
  })
  parties.settings.refreshTokens = true
  app = createServer(separate ? remote : undefined)
}

const createServer = (remote?: ReturnType<typeof createRemoteSigners>) =>
  createApp({
    ...{ db, webUrl: origin, trustLists: [], reportError: (error: unknown) => reported.push(error) },
    signers: remote?.signers,
    auth: createAuth({ db, secret: 'x'.repeat(32), webUrl: origin, enroll: remote?.enroll }),
    fetch: async (url, init) => {
      requested.push(String(url))
      const response = await parties.app.fetch(new Request(String(url), init as RequestInit))
      await onAnswer?.(String(url))
      return response
    },
  })

afterEach(() => void vi.restoreAllMocks())

async function request(cookie: string, method: string, path: string, body?: unknown) {
  const response = await app.request(`${origin}${path}`, {
    method,
    headers: { origin, cookie, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  const cookies = response.headers.getSetCookie().map((value) => value.split(';')[0])
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : undefined, cookie: cookies.join('; ') }
}

async function signUp(name: string) {
  const key = await createSoftwarePasskey(name)
  const options = await request('', 'GET', `/api/auth/passkey/generate-register-options?name=${name}&context=${name}`)
  const response = await key.register(options.body, { origin })
  const body = { response, name, createSession: true }
  const { status, cookie } = await request(options.cookie, 'POST', '/api/auth/passkey/verify-registration', body)
  expect(status).toBe(200)
  const [row] = await db.select().from(passkey).where(eq(passkey.credentialID, key.id))
  const call = (method: string, path: string, body?: unknown) => request(cookie, method, `/api${path}`, body)
  return { key, call, userId: row?.userId ?? '' }
}
type User = Awaited<ReturnType<typeof signUp>>

async function receive({ call }: User, options?: OfferOptions) {
  const { id } = (await call('POST', '/requests', { input: parties.createOffer(options) })).body
  return call('POST', `/requests/${id}/approve`, {})
}

async function confirmed({ call, key }: User, action: 'revocation' | 'deletion') {
  const options = await call('POST', `/wallet/${action}`)
  expect(options.status).toBe(200)
  return key.confirm(options.body)
}
const revoke = async (user: User) =>
  user.call('POST', '/wallet/revoke', { confirmation: await confirmed(user, 'revocation') })
const remove = async (user: User) =>
  user.call('POST', '/wallet/delete', { confirmation: await confirmed(user, 'deletion') })

interface Reference {
  uri: string
  idx: number
}
/** Of all attestations that the issuer got since the last time. */
function takeReferences() {
  const { wallet, key } = parties.attestations
  const of = (claim: string) => (payload: Record<string, unknown>) =>
    (payload[claim] as { status: { status_list: Reference } }).status.status_list
  return {
    wallet: wallet.splice(0).map(of('client_status')),
    keys: key.splice(0).map(of('key_storage_status')),
  }
}

const loadList = async (uri: string) => (await app.request(uri)).text()
/** Without the code of the wallet or the test parties, as the order of the bits is easily wrong. */
async function statusOf({ uri, idx }: Reference): Promise<number> {
  const { sub, status_list } = decodeJwt(await loadList(uri)) as {
    sub: string
    status_list: { bits: number; lst: string }
  }
  expect([sub, status_list.bits]).toEqual([uri, 1])
  const bytes = inflateSync(Buffer.from(status_list.lst, 'base64url'))
  expect(bytes).toHaveLength(2 ** 17 / 8)
  return ((bytes[Math.floor(idx / 8)] ?? 0) >> (idx % 8)) & 1
}
const statusesOf = (references: Reference[]) => Promise.all(references.map(statusOf))

const addUser = async (id: string) => {
  const now = new Date()
  await db.insert(user).values({ id, name: id, email: `${id}@wallet.invalid`, createdAt: now, updatedAt: now })
}
const inAYear = () => Date.now() + 365 * DAY_MS

describe.each([
  ['in the wallet', false],
  ['of its own', true],
])('with a signer %s', (_, separate) => {
  let alice: User
  let bob: User
  beforeEach(async () => {
    await start(separate)
    alice = await signUp('alice')
    bob = await signUp('bob')
  })

  test('revokes all attestations of the wallet, so that the issuer can revoke its credentials', async () => {
    parties.settings.requireWalletAttestation = true
    // With a wallet attestation, and the others also with a key attestation, in both formats
    const configurations = ['pid', 'pid-attested', 'pid-attestation-proof'] as const
    for (const configurationId of configurations) {
      expect(await receive(alice, { configurationId })).toMatchObject({ status: 200 })
    }
    const ofAlice = takeReferences()
    for (const configurationId of configurations) await receive(bob, { configurationId })
    const ofBob = takeReferences()
    for (const { wallet, keys } of [ofAlice, ofBob]) {
      expect(wallet.length).toBeGreaterThanOrEqual(3)
      expect(keys).toHaveLength(2)
    }
    const [own, others] = [ofAlice, ofBob].map(({ wallet, keys }) => [...wallet, ...keys]) as [Reference[], Reference[]]
    // Each has an entry of its own
    expect(new Set([...own, ...others].map(({ uri, idx }) => `${uri} ${idx}`)).size).toBe(own.length + others.length)
    expect(new Set([...own, ...others].map(({ uri }) => uri))).toEqual(new Set([`${lists}/1`]))
    expect(new Set(await statusesOf([...own, ...others]))).toEqual(new Set([0]))
    expect(await parties.recheckWallets()).toBe(0)
    expect((await alice.call('GET', '/settings')).body.revokedAt).toBeNull()

    const before = Date.now()
    const result = await revoke(alice)
    expect(result).toMatchObject({ status: 200, body: { revokedAt: expect.any(Number) } })
    expect(result.body.revokedAt).toBeGreaterThanOrEqual(before)
    expect((await alice.call('GET', '/settings')).body.revokedAt).toBe(result.body.revokedAt)
    expect((await alice.call('PATCH', '/settings', { clientId: 'x' })).body.revokedAt).toBe(result.body.revokedAt)
    expect((await bob.call('GET', '/settings')).body.revokedAt).toBeNull()
    expect(new Set(await statusesOf(own))).toEqual(new Set([1]))
    expect(new Set(await statusesOf(others))).toEqual(new Set([0]))

    // Nothing told the issuer. It has to look
    const check = async ({ call }: User) => {
      const credentials = (await call('GET', '/credentials')).body as { id: string }[]
      expect(credentials).toHaveLength(3)
      const answers = await Promise.all(credentials.map(({ id }) => call('POST', `/credentials/${id}/status/check`)))
      return answers.map(({ body }) => body.status)
    }
    expect(await check(alice)).toEqual(['valid', 'valid', 'valid'])
    // Three copies of each
    expect(await parties.recheckWallets()).toBe(9)
    expect(await parties.recheckWallets()).toBe(0)
    expect(await check(alice)).toEqual(['revoked', 'revoked', 'revoked'])
    expect(await check(bob)).toEqual(['valid', 'valid', 'valid'])
    expect(reported).toEqual([])
  })

  test('needs a confirmation of exactly that, once', async () => {
    const attempt = (confirmation: unknown) => alice.call('POST', '/wallet/revoke', { confirmation })
    const options = async () => (await alice.call('POST', '/wallet/revocation')).body
    expect(await request('', 'POST', '/api/wallet/revocation')).toMatchObject({ status: 401 })
    expect(await alice.call('POST', '/wallet/revoke', {})).toMatchObject({ status: 400 })
    expect(await attempt(await bob.key.confirm(await options()))).toMatchObject(notConfirmed)
    expect(await attempt(await alice.key.confirm(await options(), { userVerified: false }))).toMatchObject(notConfirmed)
    const ofBob = (await bob.call('POST', '/wallet/revocation')).body
    await options()
    expect(await attempt(await alice.key.confirm(ofBob))).toMatchObject(notConfirmed)

    // Deleting is something else, in both directions
    const deletion = await confirmed(alice, 'deletion')
    await options()
    expect(await attempt(deletion)).toMatchObject(notConfirmed)
    const revocation = await confirmed(alice, 'revocation')
    await alice.call('POST', '/wallet/deletion')
    expect(await alice.call('POST', '/wallet/delete', { confirmation: revocation })).toMatchObject(notConfirmed)

    const late = await confirmed(alice, 'revocation')
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * 60_000)
    expect(await attempt(late)).toMatchObject(notConfirmed)
    vi.restoreAllMocks()
    expect((await alice.call('GET', '/settings')).body.revokedAt).toBeNull()
    expect(await receive(alice)).toMatchObject({ status: 200 })

    const right = await confirmed(alice, 'revocation')
    const { body } = await attempt(right)
    expect(await attempt(right)).toMatchObject(notConfirmed)
    // It can be done again, which changes nothing
    expect((await revoke(alice)).body).toEqual(body)
  })

  test('keeps the entries when the wallet is deleted, revoked or not', async () => {
    await receive(alice, { configurationId: 'pid-attested' })
    const own = takeReferences()
    await receive(bob)
    const others = takeReferences()
    await revoke(alice)
    expect(await remove(alice)).toMatchObject({ status: 204 })
    expect(await remove(bob)).toMatchObject({ status: 204 })
    expect(new Set(await statusesOf([...own.wallet, ...own.keys]))).toEqual(new Set([1]))
    // Deleting doesn't revoke, but nobody else gets the entry
    expect(new Set(await statusesOf(others.wallet))).toEqual(new Set([0]))
    const rows = await db.select().from(attestationStatus)
    expect(rows).toHaveLength(own.wallet.length + own.keys.length + others.wallet.length)
    expect(rows.every(({ userId }) => userId === null)).toBe(true)

    await deleteExpiredRows(db, async () => {})
    expect(await db.select().from(attestationStatus)).toHaveLength(rows.length)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 366 * DAY_MS)
    await deleteExpiredRows(db, async () => {})
    expect(await db.select().from(attestationStatus)).toEqual([])
  })
})

describe('a revoked wallet', () => {
  let alice: User
  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await start()
    alice = await signUp('alice')
  })
  const activity = async () =>
    JSON.stringify([(await alice.call('GET', '/history')).body, (await alice.call('GET', '/protocol-logs')).body])

  test('receives and renews nothing, and says nothing about it to the issuer or in the activity', async () => {
    await receive(alice)
    const [{ id }] = (await alice.call('GET', '/credentials')).body
    await receive(alice, { deferSeconds: 60 })
    const waiting = (await alice.call('POST', '/requests', { input: parties.createOffer() })).body
    const signIn = (
      await alice.call('POST', '/requests', { input: parties.createOffer({ grant: 'authorization_code' }) })
    ).body
    const { url } = (await alice.call('POST', `/requests/${signIn.id}/approve`, {})).body
    const response = await parties.signIn(url)
    parties.settings.presentationDuringIssuance = true
    const other = (
      await alice.call('POST', '/requests', { input: parties.createOffer({ grant: 'authorization_code' }) })
    ).body
    const required = (await alice.call('POST', `/requests/${other.id}/approve`, {})).body
    expect(required).toMatchObject({ type: 'presentation_required' })
    const share = async (id: string) => {
      const options = (await alice.call('POST', `/requests/${id}/confirmation`, {})).body
      return alice.call('POST', `/requests/${id}/approve`, { confirmation: await alice.key.confirm(options) })
    }

    await revoke(alice)
    const before = await activity()
    requested = []
    for (const input of [
      parties.createOffer(),
      parties.createOffer({ configurationId: 'pid-unbound' }),
      'https://parties.example/issuer',
    ]) {
      expect(await alice.call('POST', '/requests', { input })).toMatchObject(revoked)
    }
    const { protocol, data } = parties.createDcApiOffer()
    const website = { protocol, data, origin: 'https://shop.example' }
    expect(await alice.call('POST', '/requests/dc-api', website)).toMatchObject(revoked)
    expect(await alice.call('POST', `/requests/${waiting.id}/approve`, {})).toMatchObject(revoked)
    expect(await share(required.request.id)).toMatchObject(revoked)
    expect(await alice.call('POST', '/authorization-responses', { url: response })).toMatchObject(revoked)
    expect(await alice.call('POST', `/credentials/${id}/renew`)).toMatchObject(revoked)
    // Clients ask for these by themselves
    parties.finishDeferred()
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 60_000)
    const check = await alice.call('POST', '/deferred-credentials/check')
    expect(check).toMatchObject({ status: 200, body: { changed: false, deferred: [{ name: 'Test PID' }] } })
    expect(check.body.deferred[0].nextCheckAt).toBeGreaterThan(Date.now() + 5 * 60_000)
    vi.mocked(Date.now).mockRestore()
    expect(requested).toEqual([])
    expect(await activity()).toBe(before)
    expect(reported).toEqual([])

    // What waited can still be put away
    expect(await alice.call('POST', `/requests/${waiting.id}/decline`)).toMatchObject({ status: 204 })
    const [deferred] = check.body.deferred
    expect(await alice.call('DELETE', `/deferred-credentials/${deferred.id}`)).toMatchObject({ status: 204 })
  })

  test('still shares what it has', async () => {
    await receive(alice)
    await revoke(alice)
    const { id, url } = parties.createPresentationRequest()
    const request = (await alice.call('POST', '/requests', { input: url })).body
    const options = (await alice.call('POST', `/requests/${request.id}/confirmation`, {})).body
    const confirmation = await alice.key.confirm(options)
    expect(await alice.call('POST', `/requests/${request.id}/approve`, { confirmation })).toMatchObject({ status: 200 })
    expect(parties.outcome(id)).toMatchObject({ status: 'verified' })
  })

  test('gets no attestation for an issuance that was running, and those from before are revoked', async () => {
    onAnswer = async (url) => {
      if (!url.endsWith('/nonce')) return
      onAnswer = undefined
      expect(await revoke(alice)).toMatchObject({ status: 200 })
    }
    expect(await receive(alice, { configurationId: 'pid-attested' })).toMatchObject(revoked)
    const { wallet, keys } = takeReferences()
    expect(keys).toEqual([])
    expect(new Set(await statusesOf(wallet))).toEqual(new Set([1]))
    expect((await alice.call('GET', '/credentials')).body).toEqual([])
  })
})

describe('the entries', () => {
  beforeEach(async () => {
    await start()
    await addUser('alice')
    await addUser('bob')
  })

  test('are never valid for a wallet that is revoked at the same time', async () => {
    for (let round = 0; round < 10; round++) {
      const id = `user-${round}`
      await addUser(id)
      const attempts = Array.from({ length: 10 }, () => takeStatus(db, id, inAYear()))
      const [, ...taken] = await Promise.allSettled([revokeWallet(db, id), ...attempts])
      const all = await revokedEntries(db, '1')
      for (const result of taken) {
        if (result.status === 'fulfilled') expect(all).toContain(result.value.idx)
        else expect(result.reason).toMatchObject({ code: 'wallet_revoked' })
      }
    }
    // An attestation right before, and one right after
    const { idx } = await takeStatus(db, 'alice', inAYear())
    await revokeWallet(db, 'alice')
    await expect(takeStatus(db, 'alice', inAYear())).rejects.toMatchObject({ code: 'wallet_revoked' })
    expect(await revokedEntries(db, '1')).toContain(idx)
    await expect(takeStatus(db, 'nobody', inAYear())).rejects.toThrow('was deleted')
  })

  test('are revoked although it was interrupted, also after the wallet is deleted', async () => {
    const taken = [await takeStatus(db, 'alice', inAYear()), await takeStatus(db, 'alice', inAYear())]
    const other = await takeStatus(db, 'bob', inAYear())
    const entries = taken.map(({ idx }) => idx).sort()
    // Only the first step
    await db
      .update(user)
      .set({ walletRevokedAt: new Date(1000) })
      .where(eq(user.id, 'alice'))
    expect((await revokedEntries(db, '1'))?.sort()).toEqual(entries)
    await deleteUserData(db, 'alice')
    expect((await revokedEntries(db, '1'))?.sort()).toEqual(entries)
    expect(await db.select().from(attestationStatus).where(isNull(attestationStatus.userId))).toHaveLength(2)
    await expect(revokeWallet(db, 'alice')).rejects.toThrow('was deleted')

    // Without its user, a wallet is not revoked either
    await deleteUnusedWallet({ db, signers: () => ({ deletion: { deleteUnused: async () => {} } }) as never }, 'bob')
    expect(await revokedEntries(db, '1')).not.toContain(other.idx)
  })

  test('can be revoked again after it was interrupted, with the date of the first time', async () => {
    const { idx } = await takeStatus(db, 'alice', inAYear())
    await db
      .update(user)
      .set({ walletRevokedAt: new Date(1000) })
      .where(eq(user.id, 'alice'))
    expect(await revokeWallet(db, 'alice')).toBe(1000)
    expect(await db.select().from(attestationStatus)).toMatchObject([{ idx, revoked: true }])
  })

  /** Uses up the entries below `count`. */
  const fill = (count: number) =>
    db.run(sql`
      with recursive entry(idx) as (select 0 union all select idx + 1 from entry where idx + 1 < ${count})
      insert into attestation_status (list, idx, expires_at) select 1, idx, ${inAYear()} from entry`)

  test('are taken from a new list once the last one is about half full', async () => {
    await fill(2 ** 17 * 0.1)
    expect(await takeStatus(db, 'alice', inAYear())).toMatchObject({ list: '1' })
    await db.run(sql`delete from attestation_status`)
    await fill(2 ** 17)
    expect(await takeStatus(db, 'alice', inAYear())).toMatchObject({ list: '2' })
    expect(await takeStatus(db, 'alice', inAYear())).toMatchObject({ list: '2' })
  })

  test('stay on a list when one look finds more than half of the entries used', async () => {
    await fill(100)
    const random = vi.spyOn(crypto, 'getRandomValues')
    /** The first `used` candidates are taken already. */
    const look = (used: number) =>
      random.mockImplementationOnce(
        (array) => (array as unknown as Uint32Array).map((_, index) => index + (index < used ? 0 : 1000)) as never
      )
    look(20)
    expect(await takeStatus(db, 'alice', inAYear())).toEqual({ list: '1', idx: 1020 })
    look(26)
    expect(await takeStatus(db, 'alice', inAYear())).toEqual({ list: '2', idx: 0 })
  })

  test('are not all read when a list is signed', async () => {
    await takeStatus(db, 'alice', inAYear())
    await revokeWallet(db, 'alice')
    const client = (db as Awaited<ReturnType<typeof openDatabase>>).$client
    const execute = vi.spyOn(client, 'execute')
    expect(await revokedEntries(db, '1')).toHaveLength(1)
    const statements = execute.mock.calls.map(([statement]) => statement as unknown as { sql: string; args: [] })
    const plans = await Promise.all(
      statements.map(async ({ sql, args }) => {
        const { rows } = await client.execute({ sql: `explain query plan ${sql}`, args })
        return rows.map(({ detail }) => String(detail).replace(/^SEARCH |^SCAN /, ''))
      })
    )
    expect(plans).toEqual([
      // Only whether there is one
      [expect.stringContaining('(list=?)')],
      [
        expect.stringContaining('user USING INDEX user_wallet_revoked_at'),
        expect.stringContaining('attestation_status_user_id (user_id=? AND revoked=?)'),
      ],
      [expect.stringContaining('attestation_status_revoked')],
    ])
  })

  test('are tried again when another one took the same first', async () => {
    const random = vi.spyOn(crypto, 'getRandomValues')
    const next = (value: number) =>
      random.mockImplementationOnce((array) => (array as unknown as Uint32Array).fill(value) as never)
    next(5)
    expect(await takeStatus(db, 'alice', inAYear())).toEqual({ list: '1', idx: 5 })
    next(5)
    next(6)
    expect(await takeStatus(db, 'bob', inAYear())).toEqual({ list: '1', idx: 6 })
    next(7)
    next(7)
    next(8)
    const both = await Promise.all([takeStatus(db, 'alice', inAYear()), takeStatus(db, 'bob', inAYear())])
    expect(new Set(both.map(({ idx }) => idx)).size).toBe(2)
  })
})

describe('the status lists', () => {
  let alice: User
  beforeEach(async () => {
    await start()
    alice = await signUp('alice')
  })

  test('can be kept for five minutes, and are only there when attestations refer to them', async () => {
    expect((await app.request(`${lists}/1`)).status).toBe(404)
    await receive(alice)
    const response = await app.request(`${lists}/1`)
    expect(response.headers.get('Content-Type')).toBe('application/statuslist+jwt')
    expect(response.headers.get('Cache-Control')).toBe('public, max-age=300')
    const { iat = 0, exp, ttl } = decodeJwt(await response.text())
    expect([exp, ttl]).toEqual([iat + 24 * 60 * 60, 300])
    for (const id of ['0', '2', '01', '1.0', '-1', 'x', '%20', '1e0', '99999999999999999999']) {
      expect([id, (await app.request(`${lists}/${id}`)).status]).toEqual([id, 404])
    }
  })

  test('are signed again after a minute, and at once when a wallet was revoked', async () => {
    await receive(alice)
    const [reference] = takeReferences().wallet as [Reference]
    // Another server, or an isolate of Cloudflare
    const [here, other] = [app, createServer()]
    const list = await loadList(`${lists}/1`)
    expect(await loadList(`${lists}/1`)).toBe(list)
    const kept = await (await other.request(`${lists}/1`)).text()
    await revoke(alice)
    expect(await statusOf(reference)).toBe(1)
    expect((await loadList(`${lists}/1`)).length).toBe(list.length)
    expect(await (await other.request(`${lists}/1`)).text()).toBe(kept)
    app = other
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000)
    expect(await statusOf(reference)).toBe(1)
    app = here
  })

  test('are not kept when a wallet was revoked while they were read', async () => {
    await receive(alice)
    const [reference] = takeReferences().wallet as [Reference]
    const sign = vi.spyOn(crypto.subtle, 'sign')
    const original = sign.getMockImplementation() ?? SubtleCrypto.prototype.sign.bind(crypto.subtle)
    const confirmation = await confirmed(alice, 'revocation')
    // The issuer asked for it a moment ago
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000)
    sign.mockImplementationOnce(async (...args) => {
      expect(await alice.call('POST', '/wallet/revoke', { confirmation })).toMatchObject({ status: 200 })
      return original(...(args as Parameters<typeof original>))
    })
    await loadList(`${lists}/1`)
    expect(sign).toHaveBeenCalled()
    expect((await alice.call('GET', '/settings')).body.revokedAt).not.toBeNull()
    expect(await statusOf(reference)).toBe(1)
  })

  test('do not change the one from before, which says that all but one are valid', async () => {
    await receive(alice)
    await revoke(alice)
    const response = await app.request('/api/wallet-provider/status-list')
    expect(response.headers.get('Cache-Control')).toBe('public, max-age=3600')
    const { sub, ttl, status_list } = decodeJwt(await response.text()) as {
      sub: string
      ttl: number
      status_list: { lst: string }
    }
    expect([sub, ttl]).toEqual([`${origin}/api/wallet-provider/status-list`, 12 * 60 * 60])
    const bytes = inflateSync(Buffer.from(status_list.lst, 'base64url'))
    // Only the entry behind the 2^14 of the wallets
    expect([...bytes.entries()].filter(([, byte]) => byte !== 0)).toEqual([[2 ** 14 / 8, 1]])
  })
})
