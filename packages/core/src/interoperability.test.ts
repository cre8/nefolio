import {
  createTestParties,
  DEFAULT_DCQL_QUERY,
  MDOC_DCQL_QUERY,
  type OfferOptions,
  type PresentationRequestOptions,
} from '@wallet/test-parties'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { inLanguage, readDisplay } from './display.ts'
import { createMemoryStores, createMemoryTrustListCache } from './memory.ts'
import { TrustLists } from './trust-lists.ts'
import { Wallet, type WalletOptions } from './wallet.ts'
import { webCrypto } from './webcrypto.ts'

/** What other issuers and verifiers do that is not in the simple flows. */

let parties: Awaited<ReturnType<typeof createTestParties>>
let stores: ReturnType<typeof createMemoryStores>
let wallet: Wallet

const fetch = async (...[url, init]: [unknown, unknown?]) =>
  parties.app.fetch(new Request(String(url), init as RequestInit))
const createWallet = (options: Partial<WalletOptions> = {}) =>
  new Wallet({ ...stores, crypto: webCrypto, fetch, redirectUri: 'https://wallet.example/callback', ...options })

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  parties = await createTestParties({ baseUrl: 'https://parties.example' })
  stores = createMemoryStores()
  wallet = createWallet()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const receive = async (options?: OfferOptions) =>
  wallet.approve((await wallet.receiveRequest(parties.createOffer(options))).id)
const request = async (options?: PresentationRequestOptions) => {
  const { id, url } = parties.createPresentationRequest(options)
  const view = await wallet.receiveRequest(url)
  if (view.type !== 'presentation') throw new Error('Not a presentation request')
  return { id, view }
}

describe('trusted authorities', () => {
  const ask = (type: string, values: string[], query: typeof DEFAULT_DCQL_QUERY | typeof MDOC_DCQL_QUERY) =>
    request({
      dcqlQuery: { credentials: query.credentials.map((q) => ({ ...q, trusted_authorities: [{ type, values }] })) },
    })

  test.each([
    ['pid', DEFAULT_DCQL_QUERY],
    ['pid-mdoc', MDOC_DCQL_QUERY],
  ] as const)('only offers credentials of the authority (%s)', async (configurationId, query) => {
    await receive({ configurationId })
    const { pid, access } = parties.authorities
    const { id, view } = await ask('aki', [access.keyIdentifier, pid.keyIdentifier], query)
    expect(view.satisfiable).toBe(true)
    await wallet.approve(view.id)
    expect(parties.outcome(id)).toMatchObject({ status: 'verified' })

    expect((await ask('aki', [access.keyIdentifier], query)).view.satisfiable).toBe(false)
  })

  test('looks for the issuer on a trust list', async () => {
    await receive()
    const [pidList = '', accessList = ''] = parties.trustListUrls
    const trust = new TrustLists({ urls: [], cache: createMemoryTrustListCache(), fetch, crypto: webCrypto })
    wallet = createWallet({ trust })
    expect((await ask('etsi_tl', [pidList], DEFAULT_DCQL_QUERY)).view.satisfiable).toBe(true)
    expect((await ask('etsi_tl', [accessList], DEFAULT_DCQL_QUERY)).view.satisfiable).toBe(false)
  })

  test.each([
    { holds: 'a credential of an issuer on the first list', credentials: 1, satisfiable: true },
    { holds: 'a credential of an issuer on no list', credentials: 1, unlisted: true },
    { holds: 'a credential without a certificate', credentials: 1, anonymous: true },
    { holds: 'nothing', credentials: 0 },
  ])('loads the same trust lists when the wallet has $holds', async (wallets) => {
    const { credentials, satisfiable = false, unlisted = false, anonymous = false } = wallets
    parties.settings.identifyIssuer = !anonymous
    if (credentials) await receive()
    expect(await wallet.listCredentials()).toHaveLength(credentials)

    // The same lists, but with the authorities of others
    const publisher = unlisted ? await createTestParties({ baseUrl: 'https://parties.example' }) : parties
    const loaded: string[] = []
    const trust = new TrustLists({
      urls: [],
      cache: createMemoryTrustListCache(),
      crypto: webCrypto,
      fetch: async (url) => {
        loaded.push(String(url))
        return publisher.app.request(String(url))
      },
    })
    wallet = createWallet({ trust })
    const [pidList = '', accessList = ''] = parties.trustListUrls
    const others = [1, 2, 3, 4].map((index) => `https://parties.example/missing/${index}`)
    const [query] = DEFAULT_DCQL_QUERY.credentials
    const { view } = await request({
      dcqlQuery: {
        credentials: [
          { ...query, trusted_authorities: [{ type: 'etsi_tl', values: [pidList, accessList] }] },
          // Nothing matches this one. Its last list is one more than the wallet loads
          {
            ...query,
            id: 'other',
            meta: { vct_values: ['other'] },
            trusted_authorities: [{ type: 'etsi_tl', values: others }],
          },
        ],
        credential_sets: [{ options: [['pid']] }, { options: [['other']], required: false }],
      },
    })
    expect(loaded).toEqual([pidList, accessList, ...others.slice(0, 3)])
    expect(view.satisfiable).toBe(satisfiable)
  })

  test('does not match an unknown kind of authority', async () => {
    await receive()
    expect((await ask('openid_federation', ['https://x.example'], DEFAULT_DCQL_QUERY)).view.satisfiable).toBe(false)
  })
})

describe('alternatives', () => {
  const dcqlQuery = {
    credentials: [...DEFAULT_DCQL_QUERY.credentials, ...MDOC_DCQL_QUERY.credentials],
    credential_sets: [{ options: [['pid'], ['pid-mdoc']] }],
  }

  test('the user chooses which credential to present', async () => {
    await receive()
    await receive({ configurationId: 'pid-mdoc' })
    for (const [choice, claim] of [
      [0, 'birthdate'],
      [1, 'birth_date'],
    ] as const) {
      const { id, view } = await request({ dcqlQuery })
      expect(view.choices).toEqual([[['pid'], ['pid-mdoc']]])
      await wallet.approve(view.id, { choices: [choice] })
      expect(parties.outcome(id)).toMatchObject({ status: 'verified', claims: { [claim]: '1984-08-12' } })
    }
  })

  test('only shows what the wallet has', async () => {
    await receive({ configurationId: 'pid-mdoc' })
    const { id, view } = await request({ dcqlQuery })
    expect(view.choices).toEqual([[['pid-mdoc']]])
    await wallet.approve(view.id)
    expect(parties.outcome(id)).toMatchObject({ status: 'verified' })
  })
})

describe('a presentation during issuance', () => {
  const start = async () => {
    await receive()
    parties.settings.presentationDuringIssuance = true
    const result = await receive({ grant: 'authorization_code', configurationId: 'pid-mdoc' })
    if (result.type !== 'presentation_required') throw new Error('The issuer does not ask for a presentation')
    return result.request
  }

  test('is shown to the user, and then the credential is received', async () => {
    const required = await start()
    expect(required).toMatchObject({ type: 'presentation', forIssuance: true, satisfiable: true })
    expect(await wallet.listCredentials()).toHaveLength(1)

    expect(await wallet.approve(required.id)).toMatchObject({ type: 'offer', credentials: [{ format: 'mso_mdoc' }] })
    expect(await wallet.listCredentials()).toHaveLength(2)
    expect(stores.keyCount()).toBe(6)
  })

  test('ends the issuance when the user declines', async () => {
    const required = await start()
    await wallet.decline(required.id)
    expect(await wallet.listCredentials()).toHaveLength(1)
    expect(stores.keyCount()).toBe(3)
  })

  test('ends the issuance when the issuer does not continue', async () => {
    const required = await start()
    const broken = createWallet({
      fetch: async (url, init) =>
        String(url).includes('/issuer/continue/') ? (new Response('', { status: 500 }) as never) : fetch(url, init),
    })
    await expect(broken.approve(required.id)).rejects.toMatchObject({ code: 'issuer_error' })
    expect(stores.keyCount()).toBe(3)
  })
})

describe('validity', () => {
  test.each([
    [0, 'valid'],
    [1, 'revoked'],
    [2, 'suspended'],
    [3, 'unknown'],
  ])('reads status %i as %s', async (status, expected) => {
    await receive()
    parties.faults.credentialStatus = status
    const [credential] = await wallet.listCredentials()
    expect(await wallet.credentialStatuses()).toEqual({ [String(credential?.id)]: expected })
  })

  test('does not know the status when the list can not be loaded', async () => {
    await receive()
    const offline = createWallet({ fetch: () => Promise.reject(new Error('Offline')) })
    expect(Object.values(await offline.credentialStatuses())).toEqual(['unknown'])
  })

  test('are read a few lists at a time, as each can be large', async () => {
    for (let index = 0; index < 8; index++) await receive()
    let [running, most, count] = [0, 0, 0]
    const slow = createWallet({
      fetch: async () => {
        most = Math.max(most, ++running)
        await new Promise((resolve) => setTimeout(resolve, 5))
        running--
        return new Response('', { status: 404 })
      },
    })
    const internals = slow as unknown as { statusReference: () => { uri: string; idx: number } }
    vi.spyOn(internals, 'statusReference').mockImplementation(() => ({
      uri: `https://issuer.example/${count++}`,
      idx: 0,
    }))
    expect(Object.values(await slow.credentialStatuses())).toEqual(Array(8).fill('unknown'))
    expect(most).toBe(5)
  })

  test('prefers a credential that is not expired', async () => {
    parties.settings.validity = '1h'
    await receive()
    parties.settings.validity = '30d'
    await receive()
    parties.settings.validity = '1h'
    await receive()
    const [, valid] = await wallet.listCredentials()
    vi.useFakeTimers({ now: Date.now() + 2 * 60 * 60 * 1000, toFake: ['Date'] })
    const { view } = await request()
    expect(view.queries[0]?.options).toHaveLength(3)
    expect(view.queries[0]?.options[0]?.credentialId).toBe(valid?.id)
    expect(valid?.validUntil).toBeGreaterThan(Date.now())
  })
})

describe('display', () => {
  test('keeps what the issuer says in each language, but no unsafe values', async () => {
    await receive()
    const [credential] = await wallet.listCredentials()
    expect(credential?.display).toEqual([
      { locale: 'en', name: 'Test PID', backgroundColor: '#1d4ed8', logo: 'https://parties.example/issuer/logo.png' },
      { locale: 'de-DE', name: 'Test-PID' },
    ])
    expect(inLanguage(credential?.display ?? [], ['de-AT', 'en'])?.name).toBe('Test-PID')
    expect(inLanguage(credential?.display ?? [], ['fr'])?.name).toBe('Test PID')
    expect(credential?.claimLabels).toMatchObject([
      { path: ['given_name'], names: [{}, { name: 'Vorname' }] },
      { path: ['birthdate'], names: [] },
    ])
  })

  test('reads the metadata of older drafts', () => {
    const display = [{ name: 'Old', logo: { url: 'https://x.example/a.png' }, background_image: { uri: 'file:///a' } }]
    expect(readDisplay('id', { format: 'dc+sd-jwt', vct: 'x', display } as never)).toEqual([
      { name: 'Old', logo: 'https://x.example/a.png' },
    ])
  })

  test('only loads images of the credential', async () => {
    await receive()
    const [credential] = await wallet.listCredentials()
    const id = String(credential?.id)
    const image = await wallet.fetchImage(id, 'https://parties.example/issuer/logo.png')
    expect(image?.headers.get('content-type')).toBe('image/png')
    expect(await wallet.fetchImage(id, 'https://parties.example/registrar/status-list')).toBeUndefined()
    expect(await wallet.fetchImage('other', 'https://parties.example/issuer/logo.png')).toBeUndefined()
  })
})

describe('refusals', () => {
  test('refuses verifiers that are not trusted when told to', async () => {
    const [, accessList = ''] = parties.trustListUrls
    const withLists = (urls: string[]) =>
      createWallet({
        requireTrustedVerifiers: true,
        trust: new TrustLists({ urls, cache: createMemoryTrustListCache(), fetch, crypto: webCrypto }),
      })
    await receive()
    wallet = withLists([])
    await expect(request({ signed: true })).rejects.toMatchObject({ code: 'untrusted' })
    wallet = withLists([accessList])
    await expect(request()).rejects.toMatchObject({ code: 'untrusted' })
    const { id, view } = await request({ signed: true })
    await wallet.approve(view.id)
    expect(parties.outcome(id)).toMatchObject({ status: 'verified' })
  })

  test('trusts a root certificate that is configured in place of a list', async () => {
    const { certificate } = parties.authorities.access
    const pem = `-----BEGIN CERTIFICATE-----\n${certificate}\n-----END CERTIFICATE-----`
    const trust = new TrustLists({
      urls: ['access=https://parties.example/root.pem'],
      cache: createMemoryTrustListCache(),
      fetch: async (url, init) => (String(url).endsWith('/root.pem') ? (new Response(pem) as never) : fetch(url, init)),
      crypto: webCrypto,
    })
    await receive()
    wallet = createWallet({ trust, requireTrustedVerifiers: true })
    expect((await request({ signed: true })).view.verifier).toMatchObject({
      name: 'Test Verifier',
      trust: { trusted: true },
    })
  })

  test('says what the verifier did not like', async () => {
    await receive()
    const { view } = await request({ extraParams: { state: 'wrong' } })
    await expect(wallet.approve(view.id)).rejects.toThrow('This is not what I asked for')
  })

  test('asks for the right transaction code', async () => {
    const offer = await wallet.receiveRequest(parties.createOffer({ txCode: '1234' }))
    await expect(wallet.approve(offer.id, { txCode: '0000' })).rejects.toThrow('did not accept the code')
  })
})
