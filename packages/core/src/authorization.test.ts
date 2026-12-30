import { createTestParties, type OfferOptions } from '@wallet/test-parties'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createMemoryStores } from './memory.ts'
import { createWalletProviderIdentity, TestWalletProvider } from './provider.ts'
import { Wallet } from './wallet.ts'
import { webCrypto } from './webcrypto.ts'

const redirectUri = 'https://wallet.example/callback'

let parties: Awaited<ReturnType<typeof createTestParties>>
let provider: TestWalletProvider
let stores: ReturnType<typeof createMemoryStores>
let wallet: Wallet
let requested: string[]

const createWallet = (options: Partial<ConstructorParameters<typeof Wallet>[0]> = {}) =>
  new Wallet({
    ...stores,
    crypto: webCrypto,
    provider,
    redirectUri,
    fetch: async (url, init) => {
      requested.push(String(url))
      return parties.app.fetch(new Request(String(url), init as RequestInit))
    },
    ...options,
  })

beforeEach(async () => {
  const identity = await createWalletProviderIdentity()
  provider = new TestWalletProvider({ loadIdentity: async () => identity, url: 'https://wallet.example/provider' })
  const root = await provider.rootCertificate()
  parties = await createTestParties({ baseUrl: 'https://parties.example', trustedWalletProviders: async () => [root] })
  stores = createMemoryStores()
  requested = []
  wallet = createWallet()
})
afterEach(() => void vi.useRealTimers())

/** Receives and approves an offer, and returns where the user has to sign in. */
const authorize = async (options: OfferOptions = {}) => {
  const offer = await wallet.receiveRequest(parties.createOffer({ grant: 'authorization_code', ...options }))
  expect(offer).toMatchObject({ signIn: { host: 'parties.example' }, txCode: undefined })
  const result = await wallet.approve(offer.id)
  if (result.type !== 'authorization') throw new Error('The user does not have to sign in')
  return result.url
}

test.each(['authorization_code', 'none'] as const)(
  'receives a credential after signing in (grant: %s)',
  async (grant) => {
    parties.settings.requireWalletAttestation = true
    const url = await authorize({ grant })
    // Pushed before, so the browser of the user only gets a reference
    expect([...new URL(url).searchParams.keys()].sort()).toEqual(['client_id', 'request_uri'])
    expect(await wallet.listCredentials()).toEqual([])

    const result = await wallet.completeAuthorization(await parties.signIn(url))
    expect(result.credentials).toMatchObject([{ name: 'Test PID', claims: { given_name: 'Erika' }, unusedCopies: 3 }])
    expect(await wallet.listCredentials()).toEqual(result.credentials)
    expect(stores.keyCount()).toBe(3)

    // The same key at both endpoints, as the authorization is bound to it
    // The first request is only to see if the issuer asks for a presentation instead
    const [, pushed, token] = parties.attestations.wallet
    expect(parties.attestations.wallet).toHaveLength(3)
    expect(pushed?.cnf).toEqual(token?.cnf)
  }
)

test('signs in with a wallet attestation and only the DPoP proof', async () => {
  parties.settings.requireWalletAttestation = true
  parties.settings.walletAttestationMethod = 'attest_jwt_client_auth_dpop'
  const url = await authorize()
  const result = await wallet.completeAuthorization(await parties.signIn(url))
  expect(result.credentials).toMatchObject([{ name: 'Test PID' }])
  const [, pushed, token] = parties.attestations.wallet
  expect(parties.attestations.wallet).toHaveLength(3)
  expect(pushed?.cnf).toEqual(token?.cnf)
})

test('tells the website that passed on the offer once the user signed in', async () => {
  const offer = parties.createDcApiOffer({ grant: 'authorization_code' })
  const { id } = await wallet.receiveDcApiRequest({ ...offer, origin: 'https://shop.example' })
  const result = await wallet.approve(id)
  if (result.type !== 'authorization') throw new Error('The user does not have to sign in')
  expect(result).not.toHaveProperty('response')
  expect(await wallet.completeAuthorization(await parties.signIn(result.url))).toMatchObject({
    credentials: [{ name: 'Test PID' }],
    response: { protocol: 'openid4vci-v1', data: {} },
  })
})

test('sends the request in the URL when the issuer does not take it before', async () => {
  parties.settings.pushedAuthorizationRequests = false
  const url = await authorize()
  expect(Object.fromEntries(new URL(url).searchParams)).toMatchObject({
    scope: 'pid',
    redirect_uri: redirectUri,
    code_challenge_method: 'S256',
    issuer_state: expect.any(String),
    dpop_jkt: expect.any(String),
  })
  await wallet.completeAuthorization(await parties.signIn(url))
  expect(await wallet.listCredentials()).toHaveLength(1)
})

test.each(['pid', 'pid-mdoc'] as const)(
  'uses authorization details and identifiers for %s',
  async (configurationId) => {
    parties.settings.scopes = false
    parties.settings.refreshTokens = true
    parties.settings.encryption = 'required'
    await wallet.completeAuthorization(await parties.signIn(await authorize({ configurationId })))
    const [credential] = await wallet.listCredentials()
    await wallet.renewCredential(credential?.id ?? '')
    expect(await wallet.listCredentials()).toHaveLength(1)
  }
)

test('reports that the user cancelled', async () => {
  const response = await parties.signIn(await authorize(), 'cancel')
  await expect(wallet.completeAuthorization(response)).rejects.toMatchObject({
    code: 'issuer_error',
    message: expect.stringContaining('The user cancelled'),
  })
  expect(stores.keyCount()).toBe(0)
})

test('does not send the code when the response is from another issuer', async () => {
  parties.faults.wrongAuthorizationIssuer = true
  const response = await parties.signIn(await authorize())
  requested = []
  await expect(wallet.completeAuthorization(response)).rejects.toMatchObject({
    code: 'issuer_error',
    message: expect.stringContaining("'iss'"),
  })
  expect(requested.filter((url) => url.endsWith('/token'))).toEqual([])
  expect(stores.keyCount()).toBe(0)
})

test('only accepts a response to its own request, and only once', async () => {
  const response = await parties.signIn(await authorize())
  const { storage, signer } = createMemoryStores()
  await expect(createWallet({ storage, signer }).completeAuthorization(response)).rejects.toMatchObject({
    code: 'request_not_found',
  })
  await wallet.completeAuthorization(response)
  await expect(wallet.completeAuthorization(response)).rejects.toMatchObject({ code: 'request_not_found' })
  await expect(wallet.completeAuthorization(redirectUri)).rejects.toMatchObject({ code: 'invalid_request' })
})

test('can not be completed with the id of an offer, or approved while the user signs in', async () => {
  const offer = await wallet.receiveRequest(parties.createOffer({ grant: 'authorization_code' }))
  await expect(wallet.completeAuthorization(`${redirectUri}?state=${offer.id}&code=x`)).rejects.toMatchObject({
    code: 'invalid_request',
  })
  const result = await wallet.approve(offer.id)
  const response = await parties.signIn(result.type === 'authorization' ? result.url : '')
  const state = new URL(response).searchParams.get('state') ?? ''
  await expect(wallet.approve(state)).rejects.toMatchObject({ code: 'request_not_found' })
  await wallet.completeAuthorization(response)
})

test('gives the user an hour to sign in', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const response = await parties.signIn(await authorize())
  vi.setSystemTime(Date.now() + 61 * 60 * 1000)
  await expect(wallet.completeAuthorization(response)).rejects.toMatchObject({ code: 'request_not_found' })
  expect(stores.keyCount()).toBe(0)
})

test('needs a redirect URI', async () => {
  wallet = createWallet({ redirectUri: undefined })
  await expect(wallet.receiveRequest(parties.createOffer({ grant: 'authorization_code' }))).rejects.toMatchObject({
    code: 'unsupported',
  })
})
