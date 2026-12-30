import { createTestParties, MDOC_DCQL_QUERY, OVERASKING_DCQL_QUERY } from '@wallet/test-parties'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { createMemoryStores, createMemoryTrustListCache } from './memory.ts'
import { TrustLists } from './trust-lists.ts'
import { Wallet } from './wallet.ts'
import { webCrypto } from './webcrypto.ts'

const HOUR_MS = 60 * 60 * 1000

let parties: Awaited<ReturnType<typeof createTestParties>>
let trust: TrustLists
let wallet: Wallet
let requested: string[]
let offline: boolean

/** `listsOf` publishes the trust lists. With other parties than those the wallet talks to, nobody is on them. */
const setUp = async ({ urls, listsOf }: { urls?: string[]; listsOf?: typeof parties } = {}) => {
  requested = []
  offline = false
  const fetch: ConstructorParameters<typeof Wallet>[0]['fetch'] = async (url, init) => {
    requested.push(String(url))
    if (offline) throw new Error('Offline')
    const { app } = String(url).includes('/trust/') && listsOf ? listsOf : parties
    return app.fetch(new Request(String(url), init as RequestInit))
  }
  trust = new TrustLists({
    urls: urls ?? parties.trustListUrls,
    cache: createMemoryTrustListCache(),
    fetch,
    crypto: webCrypto,
  })
  wallet = new Wallet({ ...createMemoryStores(), crypto: webCrypto, fetch, trust })
}

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  parties = await createTestParties({ baseUrl: 'https://parties.example' })
  await setUp()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const receiveOffer = async (configurationId?: 'pid' | 'pid-mdoc') => {
  const offer = await wallet.receiveRequest(parties.createOffer({ configurationId }))
  if (offer.type !== 'offer') throw new Error('Not an offer')
  return offer
}
const receivePid = async (configurationId?: 'pid' | 'pid-mdoc') => {
  await wallet.approve((await receiveOffer(configurationId)).id)
  return (await wallet.listCredentials()).at(-1)
}
const verifierOf = async (options: Parameters<typeof parties.createPresentationRequest>[0]) => {
  const request = await wallet.receiveRequest(parties.createPresentationRequest(options).url)
  if (request.type !== 'presentation') throw new Error('Not a presentation request')
  return request.verifier
}

describe('issuers', () => {
  test('are trusted by their access certificate, and registered', async () => {
    const { issuer } = await receiveOffer()
    expect(issuer).toEqual({
      identifier: 'https://parties.example/issuer',
      name: 'Registered Issuer',
      signed: true,
      trust: {
        trusted: true,
        name: 'Test PID Issuer',
        reason:
          'On the trust list of access certificate authorities by Test Scheme Operator, through Test Access Authority',
      },
      registration: {
        valid: true,
        name: 'Registered Issuer',
        purpose: 'Issues test PIDs',
        privacyPolicy: 'https://parties.example/privacy',
        issues: [],
      },
    })
  })

  test.each(['pid', 'pid-mdoc'] as const)('of a %s have to be on the list of PID providers', async (id) => {
    expect((await receivePid(id))?.trust).toMatchObject({
      trusted: true,
      reason: 'On the trust list of PID providers by Test Scheme Operator, through Test PID Authority',
    })
  })

  test('are not trusted without a certificate', async () => {
    parties.settings.identifyIssuer = false
    const { issuer } = await receiveOffer()
    expect(issuer).toMatchObject({ signed: false, trust: { trusted: false }, registration: { valid: false } })
    expect(issuer.name).toBe('Test PID Issuer')
    expect((await receivePid())?.trust.trusted).toBe(false)
  })

  test('are not trusted for a PID by another list', async () => {
    await setUp({ urls: parties.trustListUrls.filter((url) => !url.includes('/pid')) })
    expect((await receivePid())?.trust).toEqual({ trusted: false, reason: 'There is no trust list of PID providers' })
  })
})

describe('verifiers', () => {
  test('are trusted by their access certificate, and registered', async () => {
    expect(await verifierOf({ signed: true })).toMatchObject({
      name: 'Registered Verifier',
      trust: { trusted: true },
      registration: { valid: true, purpose: 'To check that you are old enough for this test', issues: [] },
    })
    expect(await verifierOf({ signed: true, dcqlQuery: MDOC_DCQL_QUERY })).toMatchObject({
      registration: { valid: true, issues: [] },
    })
  })

  test('are not trusted when the request is not signed', async () => {
    const verifier = await verifierOf({})
    expect(verifier.trust).toEqual({ trusted: false, reason: 'It does not identify itself with a certificate' })
    expect(verifier.registration).toBeUndefined()
  })

  test('are reported when they ask for more than they registered', async () => {
    const { registration } = await verifierOf({ signed: true, dcqlQuery: OVERASKING_DCQL_QUERY })
    expect(registration).toMatchObject({ valid: true, issues: [expect.stringContaining('nationalities')] })
  })

  test('have no valid registration after it was revoked', async () => {
    parties.faults.revokedRegistration = true
    const verifier = await verifierOf({ signed: true })
    expect(verifier).toMatchObject({ trust: { trusted: true }, registration: { valid: false } })
    expect(verifier.registration?.reason).toMatch(/revoked|status/i)
  })

  test('are not trusted by the lists of someone else, who uses the same names', async () => {
    await setUp({ listsOf: await createTestParties({ baseUrl: 'https://parties.example' }) })
    const verifier = await verifierOf({ signed: true })
    expect(verifier.trust).toEqual({
      trusted: false,
      reason: 'Its certificate is not from the trust list of access certificate authorities',
    })
    expect(verifier.registration).toMatchObject({
      valid: false,
      reason: expect.stringContaining('The registrar is not trusted'),
    })
  })
})

describe('trust lists', () => {
  test('are fetched once, and again when they are due', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    await trust.states()
    await trust.states()
    expect(requested).toHaveLength(3)
    vi.setSystemTime(Date.now() + 7 * HOUR_MS)
    await trust.states()
    expect(requested).toHaveLength(6)
  })

  test('are fetched again when a user asks for it, at most once a minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    offline = true
    await trust.states()
    offline = false
    expect((await trust.check())[0]).toMatchObject({ error: 'Offline' })
    expect(requested).toHaveLength(3)
    vi.setSystemTime(Date.now() + 61 * 1000)
    const [state] = await trust.check()
    expect(state?.error).toBeUndefined()
    expect(state?.list).toMatchObject({ role: 'pid' })
    expect(requested).toHaveLength(6)
  })

  test('are fetched again for a certificate that is not on them, at most once a minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    await trust.states()
    parties = await createTestParties({ baseUrl: 'https://parties.example' })
    expect((await verifierOf({ signed: true })).trust.trusted).toBe(false)
    vi.setSystemTime(Date.now() + 61 * 1000)
    expect((await verifierOf({ signed: true })).trust.trusted).toBe(true)
  })

  test('are kept when they can not be fetched, until they expire', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    await trust.states()
    offline = true
    vi.setSystemTime(Date.now() + 7 * HOUR_MS)
    expect((await trust.states())[0]).toMatchObject({ error: 'Offline', list: { role: 'pid' } })
    vi.setSystemTime(Date.now() + 31 * 24 * HOUR_MS)
    expect((await trust.states())[0]).toEqual({
      url: expect.any(String),
      checkedAt: expect.any(Number),
      error: 'Offline',
    })
  })

  test('are not used when they are expired', async () => {
    parties.faults.expiredTrustLists = true
    const [state] = await trust.states()
    expect(state?.error).toBe('The trust list is expired')
    expect(state?.list).toBeUndefined()
    expect((await verifierOf({ signed: true })).trust).toMatchObject({
      trusted: false,
      reason: expect.stringContaining('Not all trust lists could be loaded'),
    })
  })

  test('are not used when they are changed', async () => {
    const [url = ''] = parties.trustListUrls
    const jws = await (await parties.app.request(new URL(url).pathname)).text()
    const [header = '', payload = '', signature = ''] = jws.split('.')
    const changed = Buffer.from(Buffer.from(payload, 'base64url').toString().replace('Test PID Authority', 'Evil'))
    const lists = new TrustLists({
      urls: [url],
      cache: createMemoryTrustListCache(),
      crypto: webCrypto,
      fetch: async () => new Response([header, changed.toString('base64url'), signature].join('.')),
    })
    expect(await lists.states()).toMatchObject([{ error: expect.any(String), list: undefined }])
  })
})
