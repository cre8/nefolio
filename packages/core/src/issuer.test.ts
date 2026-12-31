import { setGlobalConfig } from '@openid4vc/utils'
import { createTestParties } from '@wallet/test-parties'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { createMemoryStores } from './memory.ts'
import { createWalletProviderIdentity, TestWalletProvider } from './provider.ts'
import { Wallet } from './wallet.ts'
import { webCrypto } from './webcrypto.ts'

const issuer = 'https://parties.example/issuer'

let parties: Awaited<ReturnType<typeof createTestParties>>
let stores: ReturnType<typeof createMemoryStores>
let provider: TestWalletProvider

const createWallet = (options: Partial<ConstructorParameters<typeof Wallet>[0]> = {}) =>
  new Wallet({
    ...stores,
    crypto: webCrypto,
    provider,
    redirectUri: 'https://wallet.example/callback',
    fetch: async (url, init) => parties.app.fetch(new Request(String(url), init as RequestInit)),
    ...options,
  })

beforeEach(async () => {
  const identity = await createWalletProviderIdentity()
  provider = new TestWalletProvider({ loadIdentity: async () => identity, url: 'https://wallet.example/provider' })
  const root = await provider.rootCertificate()
  parties = await createTestParties({ baseUrl: 'https://parties.example', trustedWalletProviders: async () => [root] })
  stores = createMemoryStores()
})
afterEach(() => setGlobalConfig({ allowInsecureUrls: false }))

const describeIssuer = async (url = issuer, wallet = createWallet()) => {
  const view = await wallet.receiveRequest(url)
  if (view.type !== 'issuer') throw new Error('Not an issuer')
  return view
}
/** Like `issuerOffer` of `@wallet/client`. */
const offerOf = (configurationId: string) =>
  `openid-credential-offer://?credential_offer=${encodeURIComponent(
    JSON.stringify({ credential_issuer: issuer, credential_configuration_ids: [configurationId] })
  )}`

test('shows what an issuer has, and stores nothing', async () => {
  const wallet = createWallet()
  const view = await describeIssuer(issuer, wallet)
  expect(view).toMatchObject({
    issuer: { identifier: issuer, name: 'Test PID Issuer', signed: true, trust: { trusted: false } },
    unsupported: [],
    authorizationServers: [issuer],
  })
  expect(view.credentials.map(({ configurationId, name, format }) => [configurationId, name, format])).toEqual([
    ['pid', 'Test PID', 'dc+sd-jwt'],
    ['pid-unbound', 'Test PID (without a key)', 'dc+sd-jwt'],
    ['pid-attested', 'Test PID (attested)', 'dc+sd-jwt'],
    ['pid-attestation-proof', 'Test PID (mdoc, attested)', 'mso_mdoc'],
    ['pid-mdoc', 'Test PID (mdoc)', 'mso_mdoc'],
    // Only its type metadata has a name, which isn't loaded before the user wants the credential
    ['card', 'card', 'dc+sd-jwt'],
  ])
  expect(view.credentials.map(({ unbound }) => unbound ?? false)).toEqual([false, true, false, false, false, false])
  expect(view.credentials[0]?.display).toHaveLength(2)
  await expect(wallet.approve(view.id)).rejects.toMatchObject({ code: 'request_not_found' })
  expect(await wallet.listHistory()).toEqual([])
  expect(stores.keyCount()).toBe(0)
})

test.each([false, true])('receives a credential, starting at the issuer (several servers: %s)', async (several) => {
  parties.settings.otherAuthorizationServer = several
  const wallet = createWallet()
  const { credentials, authorizationServers } = await describeIssuer(issuer, wallet)
  // Nobody can sign in at the other one
  expect(authorizationServers).toEqual([issuer])
  const offer = await wallet.receiveRequest(offerOf(credentials[4]?.configurationId ?? ''))
  expect(offer).toMatchObject({ type: 'offer', signIn: { host: 'parties.example' } })
  const result = await wallet.approve(offer.id)
  if (result.type !== 'authorization') throw new Error('The user does not have to sign in')
  await wallet.completeAuthorization(await parties.signIn(result.url))
  expect(await wallet.listCredentials()).toMatchObject([{ name: 'Test PID (mdoc)', format: 'mso_mdoc' }])
})

test('says which credentials it does not accept', async () => {
  parties.settings.keyBinding = false
  parties.settings.unknownFormat = true
  const view = await describeIssuer(issuer, createWallet({ provider: undefined }))
  expect(view.credentials.map(({ configurationId }) => configurationId)).toEqual(['pid', 'pid-unbound', 'card'])
  expect(view.unsupported).toEqual([
    { configurationId: 'pid-attested', name: 'Test PID (attested)', reason: expect.stringContaining('attestation') },
    expect.objectContaining({ configurationId: 'pid-attestation-proof' }),
    { configurationId: 'pid-mdoc', name: 'Test PID (mdoc)', reason: expect.stringContaining('an mdoc always needs') },
    { configurationId: 'pid-unknown', name: 'Test PID (unknown)', reason: expect.stringContaining("'unknown'") },
  ])
})

test('says when the user can not sign in at the issuer', async () => {
  parties.settings.signIn = false
  await expect(describeIssuer()).rejects.toMatchObject({
    code: 'unsupported',
    message: expect.stringContaining('has to give you an offer'),
  })
})

test('finds an issuer also with a slash at the end', async () => {
  expect(await describeIssuer(`${issuer}/`)).toMatchObject({ issuer: { identifier: issuer } })
})

test('says when there is no issuer', async () => {
  await expect(describeIssuer('https://parties.example/verifier')).rejects.toMatchObject({
    code: 'invalid_request',
    message: expect.stringContaining('No issuer was found'),
  })
})

test('only uses http when local parties are allowed', async () => {
  const local = 'http://localhost:3100'
  await expect(describeIssuer(`${local}/issuer`)).rejects.toThrow('has to start with https')
  setGlobalConfig({ allowInsecureUrls: true })
  parties = await createTestParties({ baseUrl: local })
  expect(await describeIssuer(`${local}/issuer`)).toMatchObject({ issuer: { identifier: `${local}/issuer` } })
})

test('a revoked wallet refuses to receive anything, also without a provider', async () => {
  let revoked = false
  const wallet = createWallet({ provider: undefined, isRevoked: async () => revoked })
  const offer = await wallet.receiveRequest(parties.createOffer())
  await wallet.approve((await wallet.receiveRequest(parties.createOffer())).id)
  revoked = true
  const refused = { code: 'wallet_revoked' }
  await expect(wallet.approve(offer.id)).rejects.toMatchObject(refused)
  await expect(wallet.receiveRequest(parties.createOffer())).rejects.toMatchObject(refused)
  await expect(wallet.receiveRequest(issuer)).rejects.toMatchObject(refused)
  await expect(wallet.checkDeferredCredential('any')).rejects.toMatchObject(refused)
  expect(await wallet.checkDeferred()).toEqual({ deferred: [], changed: false })
  // What it has can be shared
  const request = await wallet.receiveRequest(parties.createPresentationRequest().url)
  expect(request).toMatchObject({ type: 'presentation', satisfiable: true })
})

test('a status list has the same size however many wallets are revoked', async () => {
  const sizes = new Set<number>()
  for (const every of [0, 1000, 2, 1]) {
    provider.forgetWalletStatusLists()
    const revoked = every ? Array.from({ length: 2 ** 17 / every }, (_, index) => index * every) : []
    sizes.add((await provider.walletStatusListJwt('1', async () => revoked))?.length ?? 0)
  }
  // Half of them at random is the longest
  provider.forgetWalletStatusLists()
  const random = Array.from({ length: 2 ** 17 }, (_, index) => index).filter(() => Math.random() < 0.5)
  sizes.add((await provider.walletStatusListJwt('1', async () => random))?.length ?? 0)
  expect(sizes.size).toBe(1)
  expect(await provider.walletStatusListJwt('2', async () => undefined)).toBeUndefined()
})
