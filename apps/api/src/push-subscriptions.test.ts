import { generateKeyPairSync } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { openDatabase } from './db.ts'
import { createKeyVault, type KeyVault } from './key-vault.ts'
import { createPushReceiver, verifyPushAuthorization } from './push-receiver.ts'
import { announce, createPushSender, createPushSubscriptions, type PushSender } from './push-subscriptions.ts'
import { type Database, pushSubscription, session, user } from './schema.ts'
import { createSessions } from './sessions.ts'
import { createStores } from './stores.ts'
import { createPushIdentity, type PushIdentity } from './web-push.ts'

const MINUTE = 60 * 1000

let db: Database
let vault: KeyVault
let identity: PushIdentity
let sender: PushSender
let requests: { url: string; init: RequestInit }[]
let answer: () => Response | Promise<Response>

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  db = await openDatabase(':memory:')
  vault = createKeyVault(db, 'a secret of the operator, not a real one')
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const key = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64')
  identity = await createPushIdentity(key, 'https://wallet.example')
  requests = []
  answer = () => new Response(null, { status: 201 })
  const fetch = async (url: string, init: RequestInit) => {
    requests.push({ url, init })
    return answer()
  }
  sender = createPushSender({ db, vault, identity, fetch: fetch as never })
  const now = new Date()
  const row = (id: string) => ({ id, name: id, email: `${id}@wallet.invalid`, createdAt: now, updatedAt: now })
  await db.insert(user).values(['alice', 'bob'].map(row))
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const of = (userId: string, sessionId = 'session') => createPushSubscriptions({ db, vault, userId, sessionId })
const subscribe = async (userId: string, path: string, sessionId?: string) => {
  const receiver = await createPushReceiver(`https://push.example/${path}`)
  await of(userId, sessionId).add(receiver.subscription.endpoint, receiver.subscription.keys)
  return receiver
}
const send = async () => {
  for (const { send } of await sender.take(10, [])) await send()
}
const wait = (time: number) => vi.setSystemTime(Date.now() + time)
const rows = () => db.select().from(pushSubscription)

test('tells a browser once that there is something new, and nothing else', async () => {
  const receiver = await subscribe('alice', 'secret-address')
  await subscribe('bob', 'other')
  await send()
  expect(requests).toEqual([])

  const { storage } = createStores(db, 'alice', vault, async () => {})
  const entry = {
    ...{ type: 'issuance', status: 'completed', createdAt: 1, credentials: [{ name: 'Diploma of Alice' }] },
    party: { identifier: 'https://university.example', name: 'University' },
  }
  await storage.saveHistoryEntry({ ...entry, id: 'seen' } as never)
  await send()
  expect(requests).toEqual([])
  await storage.saveHistoryEntry({ ...entry, id: 'unseen', unseen: true } as never)
  await send()
  await send()
  expect(requests).toHaveLength(1)
  const { url, init } = requests[0] as (typeof requests)[number]
  expect(url).toBe('https://push.example/secret-address')
  // Never to where someone sends it on to
  expect(init).toMatchObject({ method: 'POST', redirect: 'error' })
  const headers = init.headers as Record<string, string>
  expect(headers).toMatchObject({ TTL: '259200', 'Content-Encoding': 'aes128gcm', Topic: 'news' })
  expect((await verifyPushAuthorization(headers.Authorization ?? '', identity.publicKey)).claims).toMatchObject({
    aud: 'https://push.example',
  })
  // All that is in it
  expect(await receiver.decrypt(init.body as never)).toBe('{"news":"arrived"}')
})

test('has the address and the keys only encrypted', async () => {
  const { subscription } = await subscribe('alice', 'secret-address')
  const stored = JSON.stringify(await rows())
  for (const secret of ['secret-address', subscription.keys.auth, subscription.keys.p256dh]) {
    expect(stored).not.toContain(secret)
  }
})

test('encrypts those from before the operator set a secret, once the wallet is opened', async () => {
  const encrypted = vault
  vault = createKeyVault(db, undefined)
  await subscribe('alice', 'secret-address')
  expect(JSON.stringify(await rows())).toContain('secret-address')
  vault = encrypted
  await of('alice').list()
  expect(JSON.stringify(await rows())).not.toContain('secret-address')
  await announce(db, 'alice', 'arrived')
  await send()
  expect(requests).toMatchObject([{ url: 'https://push.example/secret-address' }])
})

test.each([['http://push.example/1'], ['https://user:password@push.example/1'], ['file:///etc/passwd'], ['nothing']])(
  'refuses the address %s',
  async (endpoint) => {
    const { subscription } = await createPushReceiver('https://push.example/1')
    await expect(of('alice').add(endpoint, subscription.keys)).rejects.toMatchObject({ code: 'invalid_request' })
    expect(await rows()).toEqual([])
  }
)

test('keeps the latest ten browsers of a user, and each only for one user', async () => {
  for (let index = 0; index < 11; index++) {
    wait(1)
    await subscribe('alice', String(index))
  }
  expect(await of('alice').list()).toHaveLength(10)
  await announce(db, 'alice', 'arrived')
  await send()
  for (let more = 0; more < 10; more++) await send()
  expect(requests.map(({ url }) => url)).not.toContain('https://push.example/0')
  expect(requests).toHaveLength(10)

  // Someone else signs in with the same browser
  await subscribe('bob', '5')
  expect(await of('alice').list()).toHaveLength(9)
  // Again, as the app does it each time that it opens
  await subscribe('bob', '5')
  expect(await of('bob').list()).toHaveLength(1)
})

test.each([404, 410])('forgets a browser that is gone, with status %s', async (status) => {
  await subscribe('alice', '1')
  await announce(db, 'alice', 'failed')
  answer = () => new Response(null, { status })
  await send()
  expect(await rows()).toEqual([])
})

test('tries again later when the push service has a problem, but not forever', async () => {
  await subscribe('alice', '1')
  await announce(db, 'alice', 'failed')
  answer = () => Promise.reject(new TypeError('fetch failed'))
  await send()
  await send()
  expect(requests).toHaveLength(1)
  wait(MINUTE)
  answer = () => new Response(null, { status: 503 })
  await send()
  expect(requests).toHaveLength(2)
  for (let minutes = 0; minutes < 600; minutes += 5) {
    wait(5 * MINUTE)
    await send()
  }
  expect(requests).toHaveLength(5)
  // Until there is something new
  await announce(db, 'alice', 'arrived')
  answer = () => new Response(null, { status: 201 })
  await send()
  expect(requests).toHaveLength(6)
  expect(await rows()).toMatchObject([{ pending: null, attempts: 0 }])
})

test('does not repeat what the push service refuses', async () => {
  await subscribe('alice', '1')
  await announce(db, 'alice', 'arrived')
  answer = () => new Response(null, { status: 403 })
  await send()
  wait(24 * 60 * MINUTE)
  await send()
  expect(requests).toHaveLength(1)
  expect(await rows()).toHaveLength(1)
})

test('two servers don’t send the same, and what comes while sending is sent after it', async () => {
  await subscribe('alice', '1')
  await announce(db, 'alice', 'arrived')
  answer = async () => {
    await announce(db, 'alice', 'failed')
    answer = () => new Response(null, { status: 201 })
    return answer()
  }
  const taken = (await Promise.all([sender.take(5, []), sender.take(5, [])])).flat()
  expect(taken).toHaveLength(1)
  await taken[0]?.send()
  expect(await rows()).toMatchObject([{ pending: 'failed' }])
  expect(await sender.take(5, ['alice'])).toEqual([])
  await send()
  expect(requests).toHaveLength(2)
})

test('says nothing that the user saw in the meantime', async () => {
  await subscribe('alice', '1')
  await announce(db, 'alice', 'arrived')
  await of('alice').clearPending()
  await send()
  expect(requests).toEqual([])
})

test('ends with the device that is signed out, and with the wallet', async () => {
  await subscribe('alice', '1', 'current')
  await subscribe('alice', '2', 'phone')
  await subscribe('alice', '3', 'expired')
  await subscribe('bob', '4', 'phone')
  const now = new Date()
  const row = { token: 'phone', userId: 'alice', expiresAt: now, createdAt: now, updatedAt: now }
  await db.insert(session).values({ id: 'phone', ...row })
  const sessions = createSessions({ db, userId: 'alice', currentId: 'current' })
  await sessions.signOut('phone')
  expect(await of('alice').list()).toHaveLength(2)
  await sessions.signOutOthers()
  expect(await of('alice').list()).toHaveLength(1)
  expect(await of('bob').list()).toHaveLength(1)
  await db.delete(user).where(eq(user.id, 'alice'))
  expect(await rows()).toMatchObject([{ userId: 'bob' }])
})
