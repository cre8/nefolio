import { WalletError } from '@wallet/core'
import { createTestParties } from '@wallet/test-parties'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { revokeWallet } from './attestation-status.ts'
import { ACTIVE_DAYS, createBackground } from './background.ts'
import { openDatabase } from './db.ts'
import { createRemoteSigners } from './remote-signer.ts'
import { backgroundTask, credential, type Database, deferredCredential, lease, pendingRequest, user } from './schema.ts'
import { createSignerApp } from './signer-app.ts'
import { createUserWallets, type UserWallets } from './user-wallets.ts'

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

let db: Database
let wallets: UserWallets
let parties: Awaited<ReturnType<typeof createTestParties>>
let others: Awaited<ReturnType<typeof createTestParties>>
let reported: unknown[]
/** What the wallets asked for, and what runs before the parties answer. */
let requests: string[]
let beforeAnswer: ((url: string) => unknown) | undefined

const fetch = async (url: string | URL, init?: unknown) => {
  requests.push(String(url))
  await beforeAnswer?.(String(url))
  const { app } = String(url).startsWith('https://others.example') ? others : parties
  return app.fetch(new Request(String(url), init as RequestInit))
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  db = await openDatabase(':memory:')
  reported = []
  requests = []
  beforeAnswer = undefined
  const trustedWalletProviders = async () => [await wallets.provider.rootCertificate()]
  parties = await createTestParties({ baseUrl: 'https://parties.example', trustedWalletProviders })
  others = await createTestParties({ baseUrl: 'https://others.example', trustedWalletProviders })
  parties.settings.refreshTokens = others.settings.refreshTokens = true
  await addUsers('alice', 'bob')
  wallets = createUserWallets(options())
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const options = () => ({
  ...{ db, webUrl: 'https://wallet.example', trustLists: [], fetch: fetch as never },
  keyEncryptionSecret: 'a secret of the operator, not a real one',
})
const addUsers = async (...ids: string[]) => {
  const now = new Date()
  const row = (id: string) => ({ id, name: id, email: `${id}@wallet.invalid`, createdAt: now, updatedAt: now })
  await db.insert(user).values(ids.map(row))
}
const start = (changes: Partial<Parameters<typeof createBackground>[0]> = {}) =>
  createBackground({ db, wallets, fetch: fetch as never, reportError: (error) => reported.push(error), ...changes })
const wait = (time: number) => vi.setSystemTime(Date.now() + time)
const walletOf = async (userId: string) => (await wallets.open(userId)).wallet
const receive = async (userId: string, options: Parameters<typeof parties.createOffer>[0] = {}, from = parties) => {
  const wallet = await walletOf(userId)
  await wallet.approve((await wallet.receiveRequest(from.createOffer(options))).id)
}
/** As if each copy was shared. */
const useUp = async (userId: string) => {
  const { storage } = await wallets.open(userId)
  for (const { id } of await storage.listCredentials()) {
    await storage.updateCredential(id, (current) => ({
      ...current,
      copies: current.copies.map((copy) => ({ ...copy, uses: 1 })),
    }))
  }
}
const list = async (userId: string) => (await walletOf(userId)).listCredentials()
const history = async (userId: string) => (await walletOf(userId)).listHistory()
const count = (path: string) => requests.filter((url) => url.endsWith(path)).length

test('receives a deferred credential without a client, and says that it is new', async () => {
  await receive('alice', { deferSeconds: 60 })
  const background = start()
  // The issuer said 5 seconds, and a client that is open comes first
  wait(10 * SECOND)
  await background.tick()
  expect(count('/deferred')).toBe(0)
  wait(11 * SECOND)
  await background.tick()
  expect(count('/deferred')).toBe(1)
  expect(await history('alice')).toMatchObject([{ status: 'pending' }])

  wait(MINUTE)
  await background.tick()
  expect(await list('alice')).toMatchObject([{ name: 'Test PID', unusedCopies: 3 }])
  expect(await history('alice')).toMatchObject([{ status: 'completed', unseen: true }])
  expect(await db.select().from(backgroundTask)).toEqual([])
  expect(await db.select().from(lease)).toEqual([])
  expect(reported).toEqual([])
})

test('asks less and less often when the issuer needs days', async () => {
  await receive('alice', { deferSeconds: 5 * DAY })
  const background = start()
  for (let passed = 0; passed < 2 * DAY; passed += 10 * MINUTE) {
    wait(10 * MINUTE)
    await background.tick()
  }
  // Every 5 seconds it would be 34,560
  expect(count('/deferred')).toBeGreaterThan(30)
  expect(count('/deferred')).toBeLessThan(70)
  // These are 288 rounds, which takes a while on a busy computer
}, 20_000)

test('says why a deferred credential did not arrive', async () => {
  await receive('alice', { deferSeconds: 60 })
  parties.finishDeferred({ denied: true })
  wait(MINUTE)
  await start().tick()
  const reason = 'The issuer does not issue the credential: You are not entitled to it'
  expect(await history('alice')).toMatchObject([{ status: 'failed', unseen: true, reason }])
})

test('renews what a client would renew, not all at once, and only once with several servers', async () => {
  await receive('alice')
  await receive('bob')
  const [before] = await list('alice')
  await useUp('alice')
  const servers = [start(), start()]
  const tick = () => Promise.all(servers.map(({ tick }) => tick()))
  await tick()
  const [task, ...more] = await db.select().from(backgroundTask)
  expect(more).toEqual([])
  expect(task).toMatchObject({ type: 'renewal', userId: 'alice' })
  expect(task?.nextAttemptAt).toBeGreaterThan(Date.now())
  expect(task?.nextAttemptAt).toBeLessThanOrEqual(Date.now() + HOUR)

  wait(HOUR)
  const tokens = count('/token')
  await tick()
  await tick()
  expect(count('/token')).toBe(tokens + 1)
  expect(await list('alice')).toMatchObject([{ id: before?.id, unusedCopies: 3, renewedAt: Date.now() }])
  expect((await list('bob'))[0]?.renewedAt).toBeUndefined()
  // It is in the activity, but nothing that the user has to know
  const [entry] = (await history('alice')).filter(({ renewed }) => renewed)
  expect(entry).toMatchObject({ status: 'completed' })
  expect(entry?.unseen).toBeUndefined()
  expect(await db.select().from(backgroundTask)).toEqual([])
})

test('leaves a credential alone that a client renewed first, or is renewing', async () => {
  await receive('alice')
  await useUp('alice')
  const background = start()
  await background.tick()
  wait(HOUR)
  const [{ id = '' } = {}] = await list('alice')
  let clients = 0
  beforeAnswer = async (url) => {
    // The client is in the middle of it
    if (!url.endsWith('/token') || clients++ > 0) return
    await background.tick()
  }
  await (await walletOf('alice')).renewCredential(id)
  expect(clients).toBe(1)
  expect((await history('alice')).filter(({ renewed }) => renewed)).toHaveLength(1)
  wait(2 * HOUR)
  await background.tick()
  expect(clients).toBe(1)
  expect(await db.select().from(backgroundTask)).toEqual([])
})

test('does nothing for a wallet that nobody uses any more, until the user is back', async () => {
  await receive('alice', { deferSeconds: 60 })
  await receive('alice')
  await useUp('alice')
  await db.update(user).set({ lastUsedAt: new Date(Date.now() - ACTIVE_DAYS * DAY) })
  const background = start()
  const before = requests.length
  for (let hour = 0; hour < 4; hour++) {
    wait(HOUR)
    await background.tick()
  }
  expect(requests).toHaveLength(before)
  await db.update(user).set({ lastUsedAt: new Date() })
  for (let hour = 0; hour < 4; hour++) {
    wait(HOUR)
    await background.tick()
  }
  expect(await list('alice')).toMatchObject([{ unusedCopies: 3 }, { unusedCopies: 3 }])
})

test('tells the user once when the issuer ended the access, and doesn’t ask again', async () => {
  await receive('alice')
  await useUp('alice')
  parties.settings.refreshTokens = false
  const background = start()
  await background.tick()
  wait(HOUR)
  await background.tick()
  const failures = async () => (await history('alice')).filter(({ status }) => status === 'failed')
  expect(await failures()).toMatchObject([
    {
      type: 'issuance',
      renewed: true,
      unseen: true,
      credentials: [{ name: 'Test PID' }],
      party: { name: 'Test PID Issuer' },
    },
  ])
  // With the log of the attempt, which isn't listed by itself then
  const { protocolLog } = await wallets.open('alice')
  expect(await protocolLog.get((await failures())[0]?.id ?? '')).toMatchObject([{ action: 'renew' }])
  expect(await protocolLog.listFailed()).toEqual([])

  const before = requests.length
  for (let day = 0; day < 5; day++) {
    wait(DAY)
    await background.tick()
  }
  expect(requests).toHaveLength(before)
  expect(await failures()).toHaveLength(1)
  // The credential is still there
  expect(await list('alice')).toHaveLength(1)
})

test.each(['refused', 'cancelled'])('does not ask again for a renewal that was deferred and then %s', async (what) => {
  await receive('alice')
  await useUp('alice')
  parties.settings.deferSeconds = 5 * DAY
  const background = start()
  let prepared = 0
  for (let passed = 0; passed < 2 * DAY; passed += HOUR / 2) {
    wait(HOUR / 2)
    await background.tick()
    for (const { id } of await db.select().from(deferredCredential)) {
      prepared++
      if (what === 'refused') parties.finishDeferred({ denied: true })
      else await (await walletOf('alice')).cancelDeferred(id)
      wait(MINUTE)
      await background.tick()
    }
  }
  expect(prepared).toBe(1)
  expect((await history('alice')).filter(({ unseen }) => unseen)).toHaveLength(what === 'refused' ? 1 : 0)

  // A new version is a new reason to try
  parties.settings.deferSeconds = undefined
  const [{ id = '' } = {}] = await list('alice')
  await (await walletOf('alice')).renewCredential(id)
  await useUp('alice')
  for (let hour = 0; hour < 4; hour++) {
    wait(HOUR)
    await background.tick()
  }
  expect(await list('alice')).toMatchObject([{ unusedCopies: 3 }])
})

test('waits longer after each failure, and gives up after some days', async () => {
  await receive('alice')
  await useUp('alice')
  beforeAnswer = () => {
    throw new TypeError('fetch failed')
  }
  const background = start()
  await background.tick()
  const attempts: number[] = []
  const begin = Date.now()
  for (let passed = 0; passed < 8 * DAY; passed += 5 * MINUTE) {
    wait(5 * MINUTE)
    const before = requests.length
    await background.tick()
    if (requests.length > before) attempts.push(Date.now() - begin)
  }
  expect(attempts).toHaveLength(8)
  const pauses = attempts.slice(1).map((time, index) => time - (attempts[index] ?? 0))
  expect(pauses[0]).toBeLessThan(15 * MINUTE)
  expect(pauses[5]).toBeGreaterThan(15 * HOUR)
  expect(attempts.at(-1)).toBeGreaterThan(2 * DAY)
  expect((await history('alice')).filter(({ status }) => status === 'failed')).toMatchObject([{ unseen: true }])
})

test('an issuer that is down holds up nobody else', async () => {
  await addUsers('carol', 'dave')
  for (const id of ['alice', 'bob', 'carol']) await receive(id, { deferSeconds: 1 })
  await receive('dave', { deferSeconds: 1 }, others)
  beforeAnswer = (url) => {
    if (url.startsWith('https://parties.example')) throw new TypeError('fetch failed')
  }
  wait(MINUTE)
  const background = start()
  await background.tick()
  // Two at once, and the third one waits with them
  expect(await db.select().from(backgroundTask)).toHaveLength(2)
  expect(await list('dave')).toHaveLength(1)
  expect(reported).toEqual([])
  const after = requests.length
  await background.tick()
  expect(requests).toHaveLength(after)

  beforeAnswer = undefined
  for (let hour = 0; hour < 4; hour++) {
    wait(HOUR)
    await background.tick()
  }
  for (const id of ['alice', 'bob', 'carol']) expect(await list(id)).toHaveLength(1)
})

test('one user with many credentials holds up nobody else', async () => {
  for (let index = 0; index < 8; index++) await receive('alice', { deferSeconds: 1 }, index % 2 ? parties : others)
  await receive('bob', { deferSeconds: 1 })
  wait(MINUTE)
  await start().tick()
  expect(await list('bob')).toHaveLength(1)
  expect(await list('alice')).toHaveLength(1)
  expect(await db.select().from(deferredCredential)).toHaveLength(7)
})

test('goes on when one wallet fails, and reports it', async () => {
  await receive('alice', { deferSeconds: 1 })
  await receive('bob', { deferSeconds: 1 })
  const { open } = wallets
  const broken = {
    ...wallets,
    open: async (id: string, more?: object) => (id === 'alice' ? Promise.reject(new Error('Broken')) : open(id, more)),
  }
  wait(MINUTE)
  const background = start({ wallets: broken })
  await background.tick()
  expect(await list('bob')).toHaveLength(1)
  expect(reported).toEqual([new Error('Broken')])
  // Not again at once
  await background.tick()
  expect(reported).toHaveLength(1)
})

test('leaves no trace of a wallet that is deleted in the meantime', async () => {
  await receive('alice', { deferSeconds: 1 })
  wait(MINUTE)
  beforeAnswer = () => db.delete(user).where(eq(user.id, 'alice'))
  await start().tick()
  expect(await db.select().from(backgroundTask)).toEqual([])
  expect(await db.select().from(credential)).toEqual([])
  expect(reported).toEqual([])
})

test('finishes what it started before it stops, and starts nothing new', async () => {
  await receive('alice')
  await useUp('alice')
  await receive('bob', { deferSeconds: 1 })
  const background = start()
  wait(MINUTE)
  let answer = () => {}
  const asked = new Promise<void>((resolve) => {
    beforeAnswer = (url) => {
      if (!url.endsWith('/deferred')) return
      resolve()
      return new Promise<void>((done) => {
        answer = done
      })
    }
  })
  const ticking = background.tick()
  await asked
  // The renewal is due by now
  await db.update(backgroundTask).set({ nextAttemptAt: 0 })
  let stopped = false
  const stopping = background.stop().then(() => {
    stopped = true
  })
  await background.tick()
  expect(stopped).toBe(false)
  answer()
  await Promise.all([stopping, ticking])
  expect(await list('bob')).toHaveLength(1)
  expect(await list('alice')).toMatchObject([{ unusedCopies: 0 }])
})

test('sends nothing new when an issuer takes too long, and keeps the refresh token', async () => {
  await receive('alice')
  await useUp('alice')
  const background = start()
  await background.tick()
  wait(HOUR)
  beforeAnswer = (url) => {
    // Answered only after 40 seconds
    if (url.endsWith('/token')) wait(40 * SECOND)
  }
  await background.tick()
  expect(count('/credential')).toBe(1)
  beforeAnswer = undefined
  wait(HOUR)
  await background.tick()
  expect(await list('alice')).toMatchObject([{ unusedCopies: 3 }])
})

test('works with a signer of its own, which signs that without the user', async () => {
  const signerDb = await openDatabase(':memory:')
  const signer = createSignerApp({
    ...{ db: signerDb, token: 't'.repeat(32), keyEncryptionSecret: 'k'.repeat(32), webUrl: 'https://wallet.example' },
  })
  const remote = createRemoteSigners({
    ...{ db, url: 'http://signer', token: 't'.repeat(32), webUrl: 'https://wallet.example' },
    fetch: async (request) => signer.fetch(request),
  })
  wallets = createUserWallets({ ...options(), signers: remote.signers })
  await remote.enroll('alice', { credentialID: 'key', publicKey: 'key', counter: 0, deviceType: 'x', backedUp: false })
  await receive('alice')
  await receive('alice', { deferSeconds: 1 })
  await useUp('alice')
  const background = start()
  for (let hour = 0; hour < 3; hour++) {
    wait(HOUR)
    await background.tick()
  }
  expect(await list('alice')).toMatchObject([{ unusedCopies: 3 }, { unusedCopies: 3 }])
  expect(reported).toEqual([])
})

test('waits for the signer without counting it as attempts', async () => {
  await receive('alice')
  await receive('bob', { deferSeconds: 1 })
  await useUp('alice')
  const checkSigner = vi.fn(async () => false)
  const background = start({ checkSigner })
  await background.tick()
  const before = requests.length
  for (let day = 0; day < 6; day++) {
    wait(DAY)
    await background.tick()
    // It is not asked again at once
    await background.tick()
  }
  expect(requests).toHaveLength(before)
  expect(checkSigner).toHaveBeenCalledTimes(6)
  expect(await db.select().from(backgroundTask)).toMatchObject([{ userId: 'alice', attempts: 0 }])

  checkSigner.mockResolvedValue(true)
  wait(2 * MINUTE)
  await background.tick()
  expect(await list('alice')).toMatchObject([{ unusedCopies: 3 }])
  expect(await list('bob')).toHaveLength(1)
  expect((await history('alice')).filter(({ status }) => status === 'failed')).toEqual([])
})

test('has one entry in the activity for all renewals of a credential, with the last log', async () => {
  await receive('alice')
  const background = start()
  for (let round = 0; round < 3; round++) {
    await useUp('alice')
    for (let hour = 0; hour < 3; hour++) {
      wait(HOUR)
      await background.tick()
    }
    expect(await list('alice')).toMatchObject([{ unusedCopies: 3 }])
  }
  const [entry, ...others] = (await history('alice')).filter(({ renewed }) => renewed)
  expect(others).toEqual([])
  expect(entry).toMatchObject({ status: 'completed' })
  expect(await (await wallets.open('alice')).protocolLog.get(entry?.id ?? '')).toHaveLength(1)
})

test('a request can be saved while the signer is down and one of someone else expired', async () => {
  const signers = () => ({ signer: { deleteKey: () => Promise.reject(new Error('The signer is down')) } }) as never
  const data = { type: 'authorization', key: { keyId: 'key' } } as never
  await db.insert(pendingRequest).values({ id: 'old', userId: 'bob', data, createdAt: Date.now() - 2 * DAY })
  wallets = createUserWallets({ ...options(), signers })
  expect(await (await walletOf('alice')).receiveRequest(parties.createOffer())).toMatchObject({ type: 'offer' })
})

test('does the housekeeping once an hour, and tells it to stop', async () => {
  const seen: boolean[] = []
  let resume = () => {}
  const background = start({
    housekeeping: async (isStopping) => {
      await new Promise<void>((resolve) => {
        resume = resolve
      })
      seen.push(isStopping())
      throw new WalletError('unsupported', 'Not now')
    },
  })
  const ticking = background.tick()
  await vi.waitFor(() => resume !== undefined)
  await background.tick()
  const stopping = background.stop()
  await vi.waitFor(() => {
    resume()
    expect(seen).toEqual([true])
  })
  await Promise.all([ticking, stopping])
  expect(reported).toHaveLength(1)
})

test('does nothing for a revoked wallet, and does not count that as an attempt', async () => {
  for (const userId of ['alice', 'bob']) {
    await receive(userId)
    await receive(userId, { deferSeconds: 60 })
    await useUp(userId)
  }
  const background = start()
  await background.tick()
  wait(HOUR)
  await revokeWallet(db, 'alice')
  const tasks = () => db.select().from(backgroundTask).where(eq(backgroundTask.userId, 'alice'))
  const before = [await tasks(), await history('alice')]
  requests = []
  for (let count = 0; count < 4; count++) {
    await background.tick()
    wait(HOUR)
  }
  // Those of bob
  expect([count('/deferred'), count('/credential')]).toEqual([1, 1])
  expect([await tasks(), await history('alice')]).toEqual(before)
  expect(reported).toEqual([])
})

test('stops quietly when the wallet is revoked in the middle', async () => {
  await receive('alice')
  await useUp('alice')
  const background = start()
  await background.tick()
  wait(HOUR)
  const before = await history('alice')
  beforeAnswer = async (url) => {
    if (url.includes('openid-credential-issuer')) await revokeWallet(db, 'alice')
  }
  await background.tick()
  expect(count('/token')).toBe(1)
  expect(await db.select().from(backgroundTask)).toMatchObject([{ userId: 'alice', attempts: 0 }])
  expect(await history('alice')).toEqual(before)
  expect(reported).toEqual([])
})
