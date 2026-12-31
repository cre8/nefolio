import { isWalletRevoked, unwrap } from '@wallet/client'
import { createTestParties } from '@wallet/test-parties'
import { beforeEach, expect, test, vi } from 'vitest'
import { createAndroidApp } from '../../api/src/android.ts'
import { createApp } from '../../api/src/app.ts'
import { createAuth } from '../../api/src/auth.ts'
import { openDatabase } from '../../api/src/db.ts'
import { createSoftwarePasskey } from '../../api/src/software-passkey.ts'

// The app as it is on Android, with the real server and a passkey in software. Only the native modules are replaced
const native = vi.hoisted(() => ({
  storage: new Map<string, string>(),
  passkey: { get: vi.fn(), create: vi.fn(), signalUnknownCredential: vi.fn() },
}))
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  AppState: { addEventListener: () => ({ remove() {} }) },
}))
vi.mock('expo', () => ({ reloadAppAsync: vi.fn() }))
vi.mock('react-native-passkey', () => ({ Passkey: native.passkey }))
vi.mock('expo-constants', () => ({ default: { expoConfig: { scheme: 'nefolio' } } }))
vi.mock('expo-linking', () => ({ createURL: (path: string) => `nefolio://${path}` }))
vi.mock('expo-network', () => ({ addNetworkStateListener: () => ({ remove() {} }) }))
vi.mock('expo-secure-store', () => ({
  getItem: (key: string) => native.storage.get(key) ?? null,
  setItem: (key: string, value: string) => native.storage.set(key, value),
  getItemAsync: async (key: string) => native.storage.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => void native.storage.set(key, value),
}))

const URL_ = 'https://nefolio.eudi-wallet.dev'
const android = createAndroidApp('AB'.repeat(32))
let parties: Awaited<ReturnType<typeof createTestParties>>

beforeEach(async () => {
  native.storage.clear()
  // The client of Better Auth remembers the session
  vi.resetModules()
  const db = await openDatabase(':memory:')
  parties = await createTestParties({
    baseUrl: 'https://parties.example',
    trustedWalletProviders: async () => [await (await app.request('/api/wallet-provider/certificate.pem')).text()],
  })
  const app = createApp({
    db,
    webUrl: URL_,
    android,
    trustLists: [],
    auth: createAuth({ db, secret: 'x'.repeat(32), webUrl: URL_, android }),
    fetch: async (url, init) => parties.app.fetch(new Request(String(url), init as RequestInit)),
  })
  vi.stubGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => app.fetch(new Request(url, init)))

  const passkey = await createSoftwarePasskey('phone')
  const origin = android?.origin ?? ''
  native.passkey.create.mockImplementation((options) => passkey.register(options, { origin }))
  native.passkey.get.mockImplementation((options) => passkey.confirm(options, { origin }))
})

test('creates a wallet, signs in again, and shares after a confirmation', async () => {
  const { api, auth, confirmPresentation, signIn, signUp } = await import('./api.ts')
  const list = async () => (await api.credentials.$get()).status
  expect(await list()).toBe(401)

  await signUp('My phone')
  expect((await auth.getSession()).data?.user.name).toBe('My phone')
  expect(await list()).toBe(200)

  await auth.signOut()
  expect(await list()).toBe(401)
  await signIn()
  expect(await list()).toBe(200)

  const receive = async (input: string) =>
    (await (await api.requests.$post({ json: { input } })).json()) as { id: string }
  const offer = await receive(parties.createOffer())
  expect((await api.requests[':id'].approve.$post({ param: offer, json: {} })).status).toBe(200)

  const { id, url } = parties.createPresentationRequest()
  const request = await receive(url)
  const confirmation = await confirmPresentation(request.id, { selection: {}, choices: [] })
  const shared = await api.requests[':id'].approve.$post({
    param: request,
    json: { selection: {}, choices: [], confirmation },
  })
  expect(shared.status).toBe(200)
  expect(parties.outcome(id)).toMatchObject({ status: 'verified' })
})

test('says why the passkey could not be used', async () => {
  const { signIn } = await import('./api.ts')
  native.passkey.get.mockRejectedValue({ error: 'NoCredentials', message: 'x' })
  await expect(signIn()).rejects.toThrow('no passkey for this wallet')
})

test('says why nothing was shared', async () => {
  const { api, confirmPresentation, signUp } = await import('./api.ts')
  await signUp('My phone')
  const input = parties.createPresentationRequest().url
  const { id } = (await (await api.requests.$post({ json: { input } })).json()) as { id: string }
  const confirm = () => confirmPresentation(id, { selection: {}, choices: [] })

  native.passkey.get.mockRejectedValue({ error: 'UserCancelled' })
  await expect(confirm()).rejects.toThrow('Nothing was shared. You cancelled it.')
  native.passkey.get.mockRejectedValue({ error: 'Native error', message: 'The incoming request cannot be validated' })
  await expect(confirm()).rejects.toThrow('The incoming request cannot be validated')
})

test('revokes the wallet after a confirmation. It then only shares what it has', async () => {
  const { api, confirmPresentation, revokeWallet, signUp } = await import('./api.ts')
  await signUp('My phone')
  const receive = (input: string) => unwrap(api.requests.$post({ json: { input } })) as Promise<{ id: string }>
  const revokedAt = async () => (await unwrap(api.settings.$get())).revokedAt
  const offer = await receive(parties.createOffer())
  await unwrap<unknown>(api.requests[':id'].approve.$post({ param: { id: offer.id }, json: {} }))

  const confirm = native.passkey.get.getMockImplementation()
  native.passkey.get.mockRejectedValue({ error: 'UserCancelled' })
  await expect(revokeWallet()).rejects.toThrow('Nothing was revoked. You cancelled it.')
  expect(await revokedAt()).toBeNull()

  native.passkey.get.mockImplementation(confirm as never)
  const revoked = await revokeWallet()
  expect(revoked).toBeGreaterThan(Date.now() - 60_000)
  expect(await revokedAt()).toBe(revoked)
  // What the screens recognise it by
  expect(await receive(parties.createOffer()).catch(isWalletRevoked)).toBe(true)

  const { id, url } = parties.createPresentationRequest()
  const param = { id: (await receive(url)).id }
  const selection = { selection: {}, choices: [] }
  const confirmation = await confirmPresentation(param.id, selection)
  await unwrap<unknown>(api.requests[':id'].approve.$post({ param, json: { ...selection, confirmation } }))
  expect(parties.outcome(id)).toMatchObject({ status: 'verified' })
})

test('deletes the wallet after a confirmation, and tells the password manager', async () => {
  const { api, auth, deleteWallet, signIn, signUp } = await import('./api.ts')
  await signUp('My phone')
  const confirm = native.passkey.get.getMockImplementation()
  native.passkey.get.mockRejectedValue({ error: 'UserCancelled' })
  await expect(deleteWallet()).rejects.toThrow('Nothing was deleted. You cancelled it.')
  expect((await api.credentials.$get()).status).toBe(200)

  native.passkey.get.mockImplementation(confirm as never)
  // Such as an old version of Play services
  native.passkey.signalUnknownCredential.mockRejectedValue(new Error('Not supported'))
  await deleteWallet()
  const credentialId = Buffer.from('phone').toString('base64url')
  expect(native.passkey.signalUnknownCredential.mock.calls).toEqual([[{ rpId: new URL(URL_).hostname, credentialId }]])
  expect((await api.credentials.$get()).status).toBe(401)
  // For the screen that then signs out
  await expect(deleteWallet()).rejects.toMatchObject({ cause: 'unauthorized' })
  await auth.signOut()
  expect((await auth.getSession()).data).toBeNull()
  await expect(signIn()).rejects.toThrow()
})
