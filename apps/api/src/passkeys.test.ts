import { createTestParties } from '@wallet/test-parties'
import { eq } from 'drizzle-orm'
import { beforeEach, expect, test } from 'vitest'
import { createApp } from './app.ts'
import { createAuth } from './auth.ts'
import { openDatabase } from './db.ts'
import { type Database, passkey, user, verification } from './schema.ts'
import { createSoftwarePasskey } from './software-passkey.ts'

type SoftwarePasskey = Awaited<ReturnType<typeof createSoftwarePasskey>>

const origin = 'https://wallet.example'
const refused = { status: 403, body: { error: 'not_confirmed' } }
let db: Database
let app: ReturnType<typeof createApp>
let parties: Awaited<ReturnType<typeof createTestParties>>
let alice: Awaited<ReturnType<typeof signUp>>

// With the real login, as it could also be used to get around the confirmation
beforeEach(async () => {
  db = await openDatabase(':memory:')
  parties = await createTestParties({
    baseUrl: 'https://parties.example',
    trustedWalletProviders: async () => [await (await app.request('/api/wallet-provider/certificate.pem')).text()],
  })
  app = createApp({
    db,
    webUrl: origin,
    trustLists: [],
    auth: createAuth({ db, secret: 'x'.repeat(32), webUrl: origin }),
    fetch: async (url, init) => parties.app.fetch(new Request(String(url), init as RequestInit)),
  })
  alice = await signUp('alice')
})

async function request(cookie: string, method: string, path: string, body?: unknown) {
  const response = await app.request(`${origin}${path}`, {
    method,
    headers: { origin, cookie, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  const cookies = response.headers.getSetCookie().map((value) => value.split(';')[0])
  const text = await response.text()
  return {
    status: response.status,
    body: text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : undefined,
    cookie: cookies.join('; '),
  }
}

async function signUp(name: string) {
  const key = await createSoftwarePasskey(name)
  const options = await request('', 'GET', `/api/auth/passkey/generate-register-options?name=${name}&context=${name}`)
  const response = await key.register(options.body, { origin })
  const body = { response, name, createSession: true }
  const { status, cookie } = await request(options.cookie, 'POST', '/api/auth/passkey/verify-registration', body)
  expect(status).toBe(200)
  const [row] = await db.select().from(passkey).where(eq(passkey.credentialID, key.id))
  const call = (method: string, path: string, body?: unknown) => request(cookie, method, path, body)
  return { key, cookie, call, id: row?.id ?? '', userId: row?.userId }
}

async function signIn(key: SoftwarePasskey) {
  const options = await request('', 'GET', '/api/auth/passkey/generate-authenticate-options')
  const response = await key.confirm(options.body)
  return request(options.cookie, 'POST', '/api/auth/passkey/verify-authentication', { response })
}

const startAdding = async (name: string, user = alice) =>
  (await user.call('POST', '/api/passkeys/registration', { name })).body

/** Adds a passkey like the web app. */
async function add(name: string, confirmWith = alice.key) {
  const key = await createSoftwarePasskey(name)
  const options = await startAdding(name)
  const confirmation = await confirmWith.confirm(options.confirmation)
  const registration = await key.register(options.registration, { origin })
  expect(await alice.call('POST', '/api/passkeys', { name, registration, confirmation })).toMatchObject({ status: 204 })
  const [row] = await db.select().from(passkey).where(eq(passkey.credentialID, key.id))
  return { key, id: row?.id ?? '' }
}

const namesOf = async (user = alice) =>
  (await user.call('GET', '/api/passkeys')).body.map(({ name }: { name: string }) => name)

test('adds a passkey that opens the same wallet and confirms presentations', async () => {
  const backup = await add('backup')
  expect((await alice.call('GET', '/api/passkeys')).body).toEqual([
    { id: alice.id, name: 'alice', createdAt: expect.any(Number) },
    { id: backup.id, name: 'backup', createdAt: expect.any(Number) },
  ])
  const options = await startAdding('third')
  expect(options.registration.excludeCredentials).toHaveLength(2)
  expect(options.confirmation).toMatchObject({ userVerification: 'required' })

  const signedIn = await signIn(backup.key)
  expect(signedIn).toMatchObject({ status: 200, body: { user: { id: alice.userId } } })

  const call = (method: string, path: string, body?: unknown) => request(signedIn.cookie, method, path, body)
  const offer = await call('POST', '/api/requests', { input: parties.createOffer() })
  await call('POST', `/api/requests/${offer.body.id}/approve`, {})
  for (const key of [backup.key, alice.key]) {
    const { id, url } = parties.createPresentationRequest()
    const received = await call('POST', '/api/requests', { input: url })
    const path = `/api/requests/${received.body.id}`
    const confirmation = await key.confirm((await call('POST', `${path}/confirmation`, {})).body)
    expect(await call('POST', `${path}/approve`, { confirmation })).toMatchObject({ status: 200 })
    expect(parties.outcome(id)).toMatchObject({ status: 'verified' })
  }

  // The new one can add another
  await add('third', backup.key)
  expect(await namesOf()).toEqual(['alice', 'backup', 'third'])
})

test('does not add a passkey without a confirmation of exactly that', async () => {
  const bob = await signUp('bob')
  const thief = await createSoftwarePasskey('thief')
  const attempt = async (
    confirm: (options: Awaited<ReturnType<typeof startAdding>>) => Promise<unknown>,
    { name = 'backup', key = thief } = {}
  ) => {
    const options = await startAdding('backup')
    const confirmation = await confirm(options)
    const registration = await key.register(options.registration, { origin })
    return alice.call('POST', '/api/passkeys', { name, registration, confirmation })
  }

  expect(await request('', 'POST', '/api/passkeys/registration', { name: 'x' })).toMatchObject({ status: 401 })
  // With the session alone, with the new passkey, and with the one of someone else
  expect(await attempt(async () => undefined)).toMatchObject({ status: 400 })
  expect(await attempt(({ confirmation }) => thief.confirm(confirmation))).toMatchObject(refused)
  expect(await attempt(({ confirmation }) => bob.key.confirm(confirmation))).toMatchObject(refused)
  expect(await attempt(async () => alice.key.confirm((await startAdding('backup', bob)).confirmation))).toMatchObject(
    refused
  )
  // Without a check of the user, on another website, and for another name
  expect(await attempt(({ confirmation }) => alice.key.confirm(confirmation, { userVerified: false }))).toMatchObject(
    refused
  )
  expect(
    await attempt(({ confirmation }) => alice.key.confirm(confirmation, { origin: 'https://evil.example' }))
  ).toMatchObject(refused)
  expect(await attempt(({ confirmation }) => alice.key.confirm(confirmation), { name: 'other' })).toMatchObject(refused)
  // Too late
  const late = await attempt(async ({ confirmation }) => {
    await db.update(verification).set({ expiresAt: new Date(Date.now() - 1) })
    return alice.key.confirm(confirmation)
  })
  expect(late).toMatchObject(refused)

  // For an earlier registration, with that or with the new one
  const earlier = await startAdding('backup')
  const old = await alice.key.confirm(earlier.confirmation)
  expect(await attempt(async () => old)).toMatchObject(refused)
  const options = await startAdding('backup')
  const swapped = {
    name: 'backup',
    registration: await thief.register(earlier.registration, { origin }),
    confirmation: await alice.key.confirm(options.confirmation),
  }
  expect(await alice.call('POST', '/api/passkeys', swapped)).toMatchObject({ status: 400 })

  // For signing in, for a presentation, and for removing a passkey
  const login = await request('', 'GET', '/api/auth/passkey/generate-authenticate-options')
  expect(await attempt(() => alice.key.confirm(login.body))).toMatchObject(refused)
  const offer = await alice.call('POST', '/api/requests', { input: parties.createOffer() })
  await alice.call('POST', `/api/requests/${offer.body.id}/approve`, {})
  const { body } = await alice.call('POST', '/api/requests', { input: parties.createPresentationRequest().url })
  const presentation = await alice.call('POST', `/api/requests/${body.id}/confirmation`, {})
  expect(await attempt(() => alice.key.confirm(presentation.body))).toMatchObject(refused)
  expect(await namesOf()).toEqual(['alice'])

  const { id } = await add('backup')
  const removal = await alice.call('POST', `/api/passkeys/${id}/removal`)
  expect(await attempt(() => alice.key.confirm(removal.body))).toMatchObject(refused)
  // One that is used already, also by another wallet
  expect(await attempt(({ confirmation }) => alice.key.confirm(confirmation), { key: bob.key })).toMatchObject({
    status: 400,
  })
  expect(await namesOf()).toEqual(['alice', 'backup'])
})

test('uses the confirmation of a new passkey once', async () => {
  const options = await startAdding('backup')
  const confirmation = await alice.key.confirm(options.confirmation)
  const send = async (id: string) => {
    const registration = await (await createSoftwarePasskey(id)).register(options.registration, { origin })
    return (await alice.call('POST', '/api/passkeys', { name: 'backup', registration, confirmation })).status
  }
  expect((await Promise.all([send('one'), send('two')])).sort()).toEqual([204, 403])
  expect(await send('three')).toBe(403)
  expect(await namesOf()).toEqual(['alice', 'backup'])
})

test('removes a passkey once another one confirmed it', async () => {
  const [backup, third] = [await add('backup'), await add('third')]
  const bob = await signUp('bob')
  const start = async (id: string) => (await alice.call('POST', `/api/passkeys/${id}/removal`)).body
  const remove = (id: string, confirmation?: unknown, user = alice) =>
    user.call('POST', `/api/passkeys/${id}/remove`, { confirmation })

  const options = await start(backup.id)
  expect(options.allowCredentials.map(({ id }: { id: string }) => id)).toEqual([alice.key.id, third.key.id])

  // With the session alone, with the passkey itself, with that of someone else, and for another passkey
  expect(await remove(backup.id)).toMatchObject({ status: 400 })
  expect(await remove(backup.id, await backup.key.confirm(await start(backup.id)))).toMatchObject(refused)
  expect(await remove(backup.id, await bob.key.confirm(await start(backup.id)))).toMatchObject(refused)
  const forThird = await alice.key.confirm(await start(third.id))
  await start(backup.id)
  expect(await remove(backup.id, forThird)).toMatchObject(refused)
  // For adding one
  const adding = await alice.key.confirm((await startAdding('fourth')).confirmation)
  await start(backup.id)
  expect(await remove(backup.id, adding)).toMatchObject(refused)
  // Without a check of the user
  const unverified = await alice.key.confirm(await start(backup.id), { userVerified: false })
  expect(await remove(backup.id, unverified)).toMatchObject(refused)
  // By another user
  expect(await bob.call('POST', `/api/passkeys/${backup.id}/removal`)).toMatchObject({ status: 404 })
  const confirmed = await alice.key.confirm(await start(backup.id))
  expect(await remove(backup.id, confirmed, bob)).toMatchObject(refused)
  expect(await namesOf()).toEqual(['alice', 'backup', 'third'])

  expect(await remove(backup.id, confirmed)).toMatchObject({ status: 204 })
  expect(await remove(third.id, confirmed)).toMatchObject(refused)
  expect(await namesOf()).toEqual(['alice', 'third'])
  expect(await signIn(backup.key)).toMatchObject({ status: 401 })

  // The one from the beginning can be removed too
  expect(await remove(alice.id, await third.key.confirm(await start(alice.id)))).toMatchObject({ status: 204 })
  expect(await signIn(third.key)).toMatchObject({ status: 200, body: { user: { id: alice.userId } } })
})

test('keeps the last passkey, also when two are removed at once', async () => {
  expect(await alice.call('POST', `/api/passkeys/${alice.id}/removal`)).toMatchObject({ status: 422 })

  const backup = await add('backup')
  const confirm = async (id: string, key: SoftwarePasskey) => ({
    confirmation: await key.confirm((await alice.call('POST', `/api/passkeys/${id}/removal`)).body),
  })
  const [first, second] = [await confirm(alice.id, backup.key), await confirm(backup.id, alice.key)]
  const results = await Promise.all([
    alice.call('POST', `/api/passkeys/${alice.id}/remove`, first),
    alice.call('POST', `/api/passkeys/${backup.id}/remove`, second),
  ])
  expect(results.filter(({ status }) => status === 204)).toHaveLength(1)
  expect(await db.select().from(passkey)).toHaveLength(1)
})

test('does not change passkeys through the endpoints of the login', async () => {
  const backup = await add('backup')
  const before = await db.select().from(passkey)
  const variants = (name: string) => [name, `${name}/`, `/${name}`, `${name}//`, `%2e/${name}`]

  for (const name of ['delete-passkey', 'update-passkey']) {
    for (const path of variants(name)) {
      const { status } = await alice.call('POST', `/api/auth/passkey/${path}`, { id: backup.id, name: 'mine' })
      expect([path, status]).toEqual([path, 404])
    }
  }

  // Whichever options an attacker gets, with or without the session
  const key = await createSoftwarePasskey('thief')
  for (const optionsCookie of [alice.cookie, '']) {
    for (const optionsPath of variants('generate-register-options')) {
      const options = await request(optionsCookie, 'GET', `/api/auth/passkey/${optionsPath}`)
      if (options.status !== 200) continue
      const response = await key.register(options.body, { origin })
      for (const path of variants('verify-registration')) {
        const cookie = `${alice.cookie}; ${options.cookie}`
        const { status } = await request(cookie, 'POST', `/api/auth/passkey/${path}`, { response, name: 'thief' })
        expect(status).toBeGreaterThanOrEqual(400)
      }
    }
  }
  expect(await db.select().from(passkey)).toEqual(before)
})

test('does not let the login add a passkey to a wallet that exists', async () => {
  const auth = createAuth({ db, secret: 'x'.repeat(32), webUrl: origin })
  const key = await createSoftwarePasskey('thief')
  // Without the check of the path in `app.ts`
  const call = (cookie: string, path: string, body?: unknown) =>
    auth.handler(
      new Request(`${origin}/api/auth/passkey/${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { origin, cookie, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      })
    )
  const options = await call(alice.cookie, 'generate-register-options')
  expect(options.status).toBe(200)
  const challenge = options.headers.getSetCookie().map((value) => value.split(';')[0])
  const response = await key.register(await options.json(), { origin })
  const cookie = [alice.cookie, ...challenge].join('; ')
  expect((await call(cookie, 'verify-registration', { response, name: 'thief' })).status).toBe(403)
  expect(await db.select().from(passkey)).toHaveLength(1)
})

test('creates no wallets once that is turned off, but the ones that exist still work', async () => {
  expect((await request('', 'GET', '/api/sign-up')).body).toEqual({ allowed: true })
  const path = '/api/auth/passkey/generate-register-options?name=mallory&context=mallory'
  const before = await request('', 'GET', path)

  app = createApp({
    db,
    webUrl: origin,
    trustLists: [],
    forbidSignUp: true,
    auth: createAuth({ db, secret: 'x'.repeat(32), webUrl: origin, forbidSignUp: true }),
    fetch: async () => new Response(),
  })
  expect((await request('', 'GET', '/api/sign-up')).body).toEqual({ allowed: false })
  const closed = { status: 403, body: { message: 'New wallets can not be created on this server' } }
  expect(await request('', 'GET', path)).toMatchObject(closed)
  // Also with the options from before
  const mallory = await createSoftwarePasskey('mallory')
  const response = await mallory.register(before.body, { origin })
  const body = { response, name: 'mallory', createSession: true }
  expect(await request(before.cookie, 'POST', '/api/auth/passkey/verify-registration', body)).toMatchObject(closed)
  expect(await db.select().from(user)).toHaveLength(1)

  const backup = await add('backup')
  expect(await signIn(backup.key)).toMatchObject({ status: 200, body: { user: { id: alice.userId } } })
})
