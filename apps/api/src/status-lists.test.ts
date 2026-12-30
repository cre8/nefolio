import { createTestParties } from '@wallet/test-parties'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createApp } from './app.ts'
import type { Auth } from './auth.ts'
import { openDatabase } from './db.ts'
import { type Database, trustList, user } from './schema.ts'
import { createStatusListCache } from './status-lists.ts'

let db: Database

beforeEach(async () => {
  db = await openDatabase(':memory:')
})
afterEach(() => vi.useRealTimers())

const urls = async () => (await db.select().from(trustList)).map(({ url }) => url)

test('removes the lists that were loaded first when there are too many, and nothing else', async () => {
  const cache = createStatusListCache(db)
  const others = ['https://lists.example/pid.jwt', 'crl:https://ca.example/crl', 'status;', 'statu']
  await db.insert(trustList).values(others.map((url) => ({ url, state: { url, checkedAt: 0 } })))
  const put = (index: number) => cache.put({ url: `status:https://issuer.example/${index}`, checkedAt: Date.now() })
  for (let index = 0; index < 100; index++) await put(index)
  // The first one is loaded again, so it is no longer the oldest
  await put(0)
  await put(100)

  const kept = await urls()
  expect(kept).toHaveLength(others.length + 100)
  expect(kept).toEqual(expect.arrayContaining([...others, 'status:https://issuer.example/0']))
  expect(kept).not.toContain('status:https://issuer.example/1')
})

test('removes outdated lists', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const cache = createStatusListCache(db)
  await cache.put({ url: 'status:old', checkedAt: Date.now() })
  vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000)
  await cache.put({ url: 'status:new', checkedAt: Date.now() })
  expect(await urls()).toEqual(['status:new'])
})

test('shares lists between users, and loads one again when a user asks for it', async () => {
  const now = new Date()
  await db
    .insert(user)
    .values(
      ['alice', 'bob'].map((id) => ({ id, name: id, email: `${id}@wallet.invalid`, createdAt: now, updatedAt: now }))
    )
  const parties = await createTestParties({
    baseUrl: 'https://parties.example',
    trustedWalletProviders: async () => [await (await app.request('/api/wallet-provider/certificate.pem')).text()],
  })
  let loaded = 0
  const app = createApp({
    ...{ db, webUrl: 'https://wallet.example', trustLists: [] },
    auth: {
      api: {
        getSession: async ({ headers }: { headers: Headers }) => {
          const id = headers.get('x-user')
          return id ? { user: { id, name: id }, session: { id } } : null
        },
      },
    } as unknown as Auth,
    fetch: async (url, init) => {
      if (String(url).endsWith('/issuer/status-list')) loaded++
      return parties.app.fetch(new Request(String(url), init as RequestInit))
    },
  })
  const call = async (userId: string, method: string, path: string, body?: object) => {
    const headers = { 'x-user': userId, 'Content-Type': 'application/json' }
    const response = await app.request(path, { method, headers, body: body && JSON.stringify(body) })
    return { status: response.status, body: await response.json() }
  }
  const receive = async (userId: string) => {
    const { body } = await call(userId, 'POST', '/api/requests', { input: parties.createOffer() })
    const approved = await call(userId, 'POST', `/api/requests/${body.id}/approve`, {})
    return approved.body.credentials[0].id as string
  }
  const statuses = async (userId: string) =>
    Object.values((await call(userId, 'GET', '/api/credentials/statuses')).body)

  const id = await receive('alice')
  await receive('bob')
  expect([await statuses('alice'), await statuses('bob')]).toEqual([['valid'], ['valid']])
  expect(loaded).toBe(1)

  parties.faults.credentialStatus = 1
  expect(await statuses('bob')).toEqual(['valid'])
  const check = `/api/credentials/${id}/status/check`
  expect(await call('bob', 'POST', check)).toMatchObject({ status: 404 })
  expect(loaded).toBe(1)
  expect(await call('alice', 'POST', check)).toMatchObject({ status: 200, body: { status: 'revoked' } })
  expect(await statuses('bob')).toEqual(['revoked'])
  expect(loaded).toBe(2)

  expect(
    await db.select().from(trustList).where(eq(trustList.url, 'status:https://parties.example/issuer/status-list'))
  ).toHaveLength(1)
  expect((await call('alice', 'GET', '/api/trust-lists')).body).toEqual([])
})
