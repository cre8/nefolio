import { createHash } from 'node:crypto'
import { parseCrl } from '@owf/x509'
import { createTestParties, MDOC_DCQL_QUERY, OVERASKING_DCQL_QUERY } from '@wallet/test-parties'
import { decodeJwt, decodeProtectedHeader, generateKeyPair, SignJWT } from 'jose'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { type Authority, createAuthority } from '../../test-parties/src/certificate.ts'
import { findTrustPath } from './certificate-chain.ts'
import { createMemoryStores, createMemoryTrustListCache } from './memory.ts'
import { parseTrustSource, TrustLists } from './trust-lists.ts'
import type { TrustRole } from './types.ts'
import { Wallet } from './wallet.ts'
import { webCrypto } from './webcrypto.ts'

vi.mock('@owf/x509', async (original) => {
  const x509 = await original<typeof import('@owf/x509')>()
  return { ...x509, parseCrl: vi.fn(x509.parseCrl) }
})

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

describe('trust lists of the user', () => {
  const listsWith = (urls: string[], own: string[], respond?: (url: string) => string) =>
    new TrustLists({
      ...{ urls, own, cache: createMemoryTrustListCache(), crypto: webCrypto },
      fetch: async (url) =>
        respond ? new Response(respond(String(url))) : parties.app.fetch(new Request(String(url))),
    })

  test('are named as such when someone is trusted through them', async () => {
    const [pid = '', access = ''] = parties.trustListUrls
    const lists = listsWith([pid, access], [access])
    const x5c = async (authority: Authority) => [
      await authority.issue((await generateKeyPair('ES256')).publicKey, 'C=DE, O=Test, CN=Test'),
    ]
    expect(await lists.evaluate({ role: 'access', x5c: await x5c(parties.authorities.access) })).toMatchObject({
      reason: expect.stringMatching(/^On your own trust list of access certificate authorities/),
    })
    expect(await lists.evaluate({ role: 'pid', x5c: await x5c(parties.authorities.pid) })).toMatchObject({
      reason: expect.stringMatching(/^On the trust list of PID providers/),
    })
  })

  test('are refused when they are too large, unlike those of the server', async () => {
    const pem = `-----BEGIN CERTIFICATE-----\n${parties.authorities.access.certificate}\n-----END CERTIFICATE-----\n`
    const own = 'access=https://own.example/root.pem'
    const server = 'access=https://server.example/root.pem'
    const states = await listsWith([own, server], [own], () => pem.repeat(1000)).states()
    expect(states).toMatchObject([
      { list: undefined, error: 'The response is larger than 512 KB' },
      { list: { role: 'access' } },
    ])
  })

  test('are refused when they have too many certificates, as each request is checked with all of them', async () => {
    const pem = `-----BEGIN CERTIFICATE-----\n${parties.authorities.access.certificate}\n-----END CERTIFICATE-----\n`
    const own = 'access=https://own.example/root.pem'
    expect(await listsWith([own], [own], () => pem.repeat(100)).states()).toMatchObject([{ list: { role: 'access' } }])
    expect(await listsWith([own], [own], () => pem.repeat(101)).states()).toMatchObject([
      { list: undefined, error: 'The trust list has more than 100 certificates' },
    ])
  })
})

describe('trust lists that a verifier names', () => {
  test('are loaded once for a request, and only the first few', async () => {
    const x5c = [await issueFrom(parties.authorities.pid)]
    const url = parties.trustListUrls.find((url) => url.includes('/pid')) ?? ''
    const isListed = trust.createListCheck()
    const others = [1, 2, 3, 4].map((index) => `https://parties.example/missing/${index}`)
    for (const other of others) expect(await isListed({ url: other, x5c })).toBe(false)
    const results = await Promise.all([1, 2, 3].map(() => isListed({ url, x5c })))
    expect(results).toEqual([true, true, true])
    expect(await isListed({ url: `${url}?another`, x5c })).toBe(false)
    expect(requested).toEqual([...others, url])
    expect(await trust.createListCheck()({ url: `${url}?another`, x5c })).toBe(true)
  })
})

test('trust lists that a verifier names have a time limit together', async () => {
  const timeout = new AbortController()
  const limit = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal)
  const lists = new TrustLists({
    urls: [],
    cache: createMemoryTrustListCache(),
    crypto: webCrypto,
    // Never answers
    fetch: (_url, init) =>
      new Promise((_resolve, reject) => {
        const signal = (init as RequestInit).signal as AbortSignal
        if (signal.aborted) reject(signal.reason)
        signal.addEventListener('abort', () => reject(signal.reason))
      }),
  })
  const isListed = lists.createListCheck()
  const first = isListed({ url: 'https://slow.example/1', x5c: ['x'] })
  timeout.abort()
  expect(await first).toBe(false)
  expect(await isListed({ url: 'https://slow.example/2', x5c: ['x'] })).toBe(false)
  expect(limit.mock.calls).toEqual([[10_000]])
})

test('a chain that is longer than any real one is not trusted', async () => {
  const { access } = parties.authorities
  const x5c = [await issueFrom(access), access.certificate]
  expect((await trust.evaluate({ role: 'access', x5c })).trusted).toBe(true)
  const padded = [...x5c, ...Array(9).fill(access.certificate)]
  expect((await trust.evaluate({ role: 'access', x5c: padded })).trusted).toBe(false)
})

test('others get their turn while a long list is read', async () => {
  const { access, pid } = parties.authorities
  let others = 0
  const timer = setInterval(() => others++, 0)
  const anchors = Array(400).fill({ certificate: pid.certificate })
  expect(await findTrustPath({ x5c: [await issueFrom(access)], anchors, crypto: webCrypto })).toBeUndefined()
  clearInterval(timer)
  expect(others).toBeGreaterThan(2)
})

describe('the signer of a trust list', () => {
  const url = 'https://parties.example/trust/pid.jwt'
  const fetchList = async () => (await parties.app.request('/trust/pid.jwt')).text()
  const chainOf = (jws: string) => decodeProtectedHeader(jws).x5c as string[]
  const fingerprint = (certificate = '', encoding: 'hex' | 'base64url' = 'hex') =>
    createHash('sha256').update(Buffer.from(certificate, 'base64')).digest(encoding)
  const listsWith = (urls: string[], respond = fetchList, cache = createMemoryTrustListCache()) =>
    new TrustLists({ urls, cache, crypto: webCrypto, fetch: async () => new Response(await respond()) })

  /** Someone who can change what is served, but doesn't have the key of the operator. */
  const signAgain = async (createChain: (certificate: string) => string[]) => {
    const { publicKey, privateKey } = await generateKeyPair('ES256')
    const other = await createAuthority('C=DE, O=Test Scheme Operator, CN=Test Scheme Operator CA')
    const x5c = createChain(await other.issue(publicKey, 'C=DE, O=Test Scheme Operator, CN=Test Trust Lists'))
    return new SignJWT(decodeJwt(await fetchList()))
      .setProtectedHeader({ alg: 'ES256', typ: 'JOSE', x5c, iat: Math.floor(Date.now() / 1000) })
      .sign(privateKey)
  }

  test.each(['hex', 'base64url'] as const)('can be named with the fingerprint of its certificate (%s)', async (as) => {
    const pin = fingerprint(chainOf(await fetchList())[0], as)
    const [state] = await listsWith([`${url}#sha256=${pin}`]).states()
    expect(state).toMatchObject({ list: { role: 'pid' } })
    expect(state?.error).toBeUndefined()
  })

  test('can be named with one of several fingerprints, or with that of its authority', async () => {
    const pin = fingerprint(chainOf(await fetchList())[1])
      .toUpperCase()
      .replace(/..(?=.)/g, '$&:')
    expect(await listsWith([`${url}#sha256=${'0'.repeat(64)},${pin}`]).states()).toMatchObject([
      { list: { role: 'pid' } },
    ])
  })

  test('is refused when it is someone else', async () => {
    const [state] = await listsWith([`${url}#sha256=${'0'.repeat(64)}`]).states()
    expect(state?.list).toBeUndefined()
    expect(state?.error).toContain(`not signed by who is expected, but by 'Test Trust Lists'`)
    expect(state?.error).toContain(fingerprint(chainOf(await fetchList())[0]))
  })

  test('is refused when the expected certificates are only put next to its own', async () => {
    const [signer = '', authority = ''] = chainOf(await fetchList())
    for (const [expected, chain] of [
      [authority, (own: string) => [own, authority]],
      [signer, (own: string) => [own, signer]],
      [authority, (own: string) => [own, signer, authority]],
    ] as const) {
      const jws = await signAgain(chain)
      // Without a fingerprint anyone can sign it
      expect((await listsWith([url], async () => jws).states())[0]?.list).toBeDefined()
      const [state] = await listsWith([`${url}#sha256=${fingerprint(expected)}`], async () => jws).states()
      expect(state).toMatchObject({ error: expect.stringContaining('not signed by who is expected') })
      expect(state?.list).toBeUndefined()
    }
  })

  test('is checked again when the fingerprint is added or changed after the list was cached', async () => {
    const cache = createMemoryTrustListCache()
    const pin = fingerprint(chainOf(await fetchList())[0])
    const load = async (source: string) => (await listsWith([source], fetchList, cache).states())[0]?.list
    expect(await load(url)).toBeDefined()
    expect(await load(`${url}#sha256=${'0'.repeat(64)}`)).toBeUndefined()
    expect(await load(`${url}#sha256=${pin}`)).toBeDefined()
    expect(await load(`${url}#sha256=${'1'.repeat(64)}`)).toBeUndefined()
  })

  test('counts for the same list when a verifier names it', async () => {
    const x5c = [await issueFrom(parties.authorities.pid)]
    const wrong = listsWith([`${url}#sha256=${'0'.repeat(64)}`])
    expect(await wrong.createListCheck()({ url, x5c })).toBe(false)
    expect(await wrong.createListCheck()({ url: `${url}?other`, x5c })).toBe(true)
    const right = listsWith([`${url}#sha256=${fingerprint(chainOf(await fetchList())[0])}`])
    expect(await right.createListCheck()({ url, x5c })).toBe(true)
    expect(await listsWith([]).createListCheck()({ url, x5c })).toBe(true)
  })

  test('can be the certificate itself for the certificate of an authority', async () => {
    const { certificate } = parties.authorities.access
    const pem = async () => `-----BEGIN CERTIFICATE-----\n${certificate}\n-----END CERTIFICATE-----`
    const source = 'access=https://parties.example/root.pem#sha256='
    expect((await listsWith([source + fingerprint(certificate)], pem).states())[0]?.list?.role).toBe('access')
    expect(await listsWith([source + '0'.repeat(64)], pem).states()).toMatchObject([
      { list: undefined, error: expect.stringContaining('not the expected one') },
    ])
  })

  test.each(['#sha256=', '#sha256=abc', '#sha-256=00', '#', `#sha256=${'0'.repeat(64)},`])(
    'is not ignored when it has a mistake (%s)',
    (fragment) => {
      expect(() => parseTrustSource(url + fragment)).toThrow()
    }
  )
})

const issueFrom = async (authority: Authority) =>
  authority.issue((await generateKeyPair('ES256')).publicKey, 'C=DE, O=Test Party, CN=Test Party')

describe('revoked certificates', () => {
  const ROOT_CRL = 'https://ca.example/root.crl'
  const CRL = 'https://ca.example/access.crl'
  const UNCHECKED = 'Whether its certificate was revoked could not be checked'

  let root: Authority
  let authority: Authority
  let leaf: string
  /** What is served, by URL. */
  let served: Record<string, () => Promise<Uint8Array | string>>
  let lists: TrustLists
  let cache: ReturnType<typeof createMemoryTrustListCache>

  const useParties = async (options: { crlUrls?: string[]; withoutCrlSign?: boolean } = {}) => {
    root = await createAuthority('C=DE, O=Test Root, CN=Test Root CA', { crlUrls: [ROOT_CRL] })
    authority = await root.createAuthority('C=DE, O=Test Access, CN=Test Issuing CA', { crlUrls: [CRL], ...options })
    leaf = await issueFrom(authority)
    served = {
      'https://ca.example/root.pem': async () =>
        `-----BEGIN CERTIFICATE-----\n${root.certificate}\n-----END CERTIFICATE-----`,
      [ROOT_CRL]: () => root.revocationList(),
      [CRL]: () => authority.revocationList(),
    }
    requested = []
    cache = createMemoryTrustListCache()
    lists = createLists()
  }
  const createLists = (own?: string[], known?: string[]) =>
    new TrustLists({
      urls: ['access=https://ca.example/root.pem'],
      own,
      known,
      cache,
      crypto: webCrypto,
      fetch: async (input) => {
        requested.push(String(input))
        const respond = served[String(input)]
        return respond ? new Response((await respond()) as BodyInit) : new Response('', { status: 404 })
      },
    })
  const evaluate = (x5c = [leaf, authority.certificate]) => lists.evaluate({ role: 'access', x5c })

  beforeEach(() => useParties())

  test('are not reported when nothing was revoked', async () => {
    expect(await evaluate()).toEqual({
      trusted: true,
      name: 'Test Party',
      reason: 'On the trust list of access certificate authorities by ca.example, through Test Root',
    })
    expect(requested).toContain(CRL)
    expect(requested).toContain(ROOT_CRL)
  })

  test('make a party untrusted', async () => {
    served[CRL] = () => authority.revocationList({ revoked: [leaf] })
    const today = new Date(Date.now() - HOUR_MS).toISOString().slice(0, 10)
    expect(await evaluate()).toEqual({
      trusted: false,
      reason: `Its certificate was revoked on ${today} (keyCompromise)`,
    })
    leaf = await issueFrom(authority)
    expect((await evaluate()).trusted).toBe(true)
  })

  test('make a party untrusted when it is an authority in between', async () => {
    served[ROOT_CRL] = () => root.revocationList({ revoked: [authority.certificate] })
    expect(await evaluate()).toMatchObject({
      trusted: false,
      reason: expect.stringContaining(`The certificate of the authority 'Test Issuing CA' was revoked`),
    })
  })

  test('are found in a CRL that is in PEM format, or named with http', async () => {
    await useParties({ crlUrls: ['ldap://ca.example/access', CRL.replace('https', 'http')] })
    const der = await authority.revocationList({ revoked: [leaf] })
    served[CRL] = async () => `-----BEGIN X509 CRL-----\n${Buffer.from(der).toString('base64')}\n-----END X509 CRL-----`
    expect((await evaluate()).trusted).toBe(false)
  })

  test('are ignored in a CRL that someone else signed', async () => {
    const other = await root.createAuthority('C=DE, O=Test Access, CN=Test Issuing CA')
    served[CRL] = () => other.revocationList({ revoked: [leaf] })
    expect(await evaluate()).toMatchObject({ trusted: true, reason: expect.stringContaining(UNCHECKED) })
  })

  test('are ignored in a CRL of an authority that may not sign one', async () => {
    await useParties({ withoutCrlSign: true })
    served[CRL] = () => authority.revocationList({ revoked: [leaf] })
    expect(await evaluate()).toMatchObject({ trusted: true, reason: expect.stringContaining(UNCHECKED) })
  })

  test.each([
    ['is expired', { nextUpdate: new Date(Date.now() - 1000) }],
    ['is not valid yet', { thisUpdate: new Date(Date.now() + HOUR_MS) }],
    ['does not say until when it is valid', { nextUpdate: null }],
  ])('are not ruled out by a CRL that %s', async (_, options) => {
    served[CRL] = () => authority.revocationList(options)
    expect(await evaluate()).toMatchObject({ trusted: true, reason: expect.stringContaining(UNCHECKED) })
  })

  test.each([
    ['can not be reached', undefined],
    ['is something else', async () => '<html>'],
    ['is too large', async () => new Uint8Array(512 * 1024 + 1)],
  ])('are not ruled out when the CRL %s', async (_, respond) => {
    if (respond) served[CRL] = respond
    else delete served[CRL]
    expect(await evaluate()).toMatchObject({
      trusted: true,
      reason: expect.stringContaining(`${UNCHECKED}: the CRL could not be loaded from ${CRL}`),
    })
  })

  test('are looked for in a smaller CRL when the user chose the list, as it is parsed each time', async () => {
    const url = 'access=https://ca.example/root.pem'
    served[CRL] = async () => new Uint8Array(32 * 1024 + 1)
    lists = createLists([url])
    expect(await evaluate()).toMatchObject({ trusted: true, reason: expect.stringContaining(UNCHECKED) })
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('larger than the maximum of 32768 bytes'))

    served[CRL] = () => authority.revocationList({ revoked: [leaf] })
    cache = createMemoryTrustListCache()
    lists = createLists([url])
    expect((await evaluate()).trusted).toBe(false)
  })

  test('are looked for in a larger CRL when the operator knows the list that the user chose', async () => {
    const url = 'access=https://ca.example/root.pem'
    const { publicKey } = await generateKeyPair('ES256')
    const others = await Promise.all([...Array(900)].map(() => authority.issue(publicKey, 'CN=Another Party')))
    const crl = await authority.revocationList({ revoked: [...others, leaf] })
    expect(crl.length).toBeGreaterThan(32 * 1024)
    served[CRL] = async () => crl
    // With the same cache, in which neither must change what the other finds
    for (const _ of [1, 2]) {
      lists = createLists([url])
      expect(await evaluate()).toMatchObject({ trusted: true, reason: expect.stringContaining(UNCHECKED) })
      lists = createLists([url], [url])
      expect((await evaluate()).trusted).toBe(false)
    }

    cache = createMemoryTrustListCache()
    served[CRL] = async () => new Uint8Array(512 * 1024 + 1)
    lists = createLists([url], [url])
    expect(await evaluate()).toMatchObject({ trusted: true, reason: expect.stringContaining(UNCHECKED) })
  })

  test('are not ruled out when the list has the certificate of the party itself', async () => {
    served['https://ca.example/root.pem'] = async () =>
      `-----BEGIN CERTIFICATE-----\n${leaf}\n-----END CERTIFICATE-----`
    expect(await evaluate()).toMatchObject({ trusted: true, reason: expect.stringContaining(UNCHECKED) })
  })

  test('are not looked for without a CRL', async () => {
    await useParties({ crlUrls: [] })
    const { trusted, reason } = await evaluate()
    expect(trusted).toBe(true)
    expect(reason).not.toContain('could not be checked')
  })

  test('are not looked for when the party is not trusted anyway', async () => {
    const other = await createAuthority('CN=Other', { crlUrls: ['https://internal.example/'] })
    expect((await evaluate([await issueFrom(other), other.certificate])).trusted).toBe(false)
    expect(requested).toEqual(['https://ca.example/root.pem'])
  })

  test('are looked for in every CRL that is named, up to a limit', async () => {
    await useParties({ crlUrls: [...Array(9).keys()].map((index) => `https://ca.example/${index}`) })
    expect((await evaluate()).reason).toContain(UNCHECKED)
    expect(requested.filter((url) => !url.endsWith('.pem'))).toHaveLength(6)
  })

  test('are looked for only once in a CRL that is named several times', async () => {
    const outdated = 'https://ca.example/outdated.crl'
    await useParties({ crlUrls: [...Array(50).fill(outdated), CRL] })
    served[outdated] = () => authority.revocationList({ nextUpdate: new Date(Date.now() - 1000) })
    served[CRL] = () => authority.revocationList({ revoked: [leaf] })
    for (const _ of ['loaded', 'cached']) {
      vi.mocked(parseCrl).mockClear()
      expect((await evaluate()).trusted).toBe(false)
      // With the one of the root
      expect(parseCrl).toHaveBeenCalledTimes(3)
    }
  })

  test('are looked for in a limited number of CRLs, also when they are cached', async () => {
    const crlUrls = [...Array(20).keys()].map((index) => `https://ca.example/${index}`)
    await useParties({ crlUrls })
    const crl = await authority.revocationList({ nextUpdate: new Date(Date.now() - 1000) })
    for (const url of crlUrls) served[url] = async () => crl
    // Each time, more of them could get into the cache
    for (const _ of [1, 2, 3, 4]) {
      vi.mocked(parseCrl).mockClear()
      expect(await evaluate()).toMatchObject({ trusted: true, reason: expect.stringContaining(UNCHECKED) })
      expect(parseCrl).toHaveBeenCalledTimes(6)
    }
  })

  test('are found for an authority, whatever the certificates below it name', async () => {
    const crlUrls = [...Array(6).keys()].map((index) => `https://ca.example/${index}`)
    let below = await root.createAuthority('CN=Revoked CA', { crlUrls, pathLength: 9 })
    const revoked = await root.revocationList({ revoked: [below.certificate] })
    served[ROOT_CRL] = async () => revoked
    const chain = [below.certificate]
    for (let pathLength = 5; pathLength >= 0; pathLength--) {
      below = await below.createAuthority(`CN=CA ${pathLength}`, { crlUrls, pathLength })
      chain.unshift(below.certificate)
    }
    chain.unshift(await issueFrom(below))
    for (const _ of ['loaded', 'cached']) {
      expect(await evaluate(chain)).toMatchObject({
        trusted: false,
        reason: expect.stringContaining(`The certificate of the authority 'Revoked CA' was revoked`),
      })
    }
  })

  test('are found for an authority with a CRL that can not be reached, whatever is below it', async () => {
    root = await createAuthority('CN=Root', { crlUrls: ['https://ca.example/missing', ROOT_CRL] })
    let below = await root.createAuthority('CN=Revoked CA', { crlUrls: ['http://ca.example/0'], pathLength: 9 })
    const revoked = await root.revocationList({ revoked: [below.certificate] })
    served['https://ca.example/root.pem'] = async () =>
      `-----BEGIN CERTIFICATE-----\n${root.certificate}\n-----END CERTIFICATE-----`
    served[ROOT_CRL] = async () => revoked
    const chain = [below.certificate]
    for (let pathLength = 3; pathLength >= 0; pathLength--) {
      const crlUrls = [`http://ca.example/below-${pathLength}`]
      below = await below.createAuthority(`CN=CA ${pathLength}`, { crlUrls, pathLength })
      chain.unshift(below.certificate)
    }
    chain.unshift(await issueFrom(below))
    expect((await evaluate(chain)).trusted).toBe(false)
  })

  test('are found below an authority that names many CRLs, of which the first is enough', async () => {
    const crlUrls = [ROOT_CRL, ...[...Array(5).keys()].map((index) => `https://ca.example/${index}`)]
    root = await createAuthority('CN=Root', { crlUrls })
    authority = await root.createAuthority('CN=CA', { crlUrls: [CRL] })
    leaf = await issueFrom(authority)
    served['https://ca.example/root.pem'] = async () =>
      `-----BEGIN CERTIFICATE-----\n${root.certificate}\n-----END CERTIFICATE-----`
    served[CRL] = () => authority.revocationList({ revoked: [leaf] })
    for (const _ of ['loaded', 'cached']) {
      expect(await evaluate()).toMatchObject({ trusted: false, reason: expect.stringContaining('Its certificate') })
    }
  })

  test('are found within minutes, while the CRL is cached', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    await evaluate()
    const before = requested.length
    served[CRL] = () => authority.revocationList({ revoked: [leaf] })
    expect((await evaluate()).trusted).toBe(true)
    expect(requested).toHaveLength(before)
    vi.setSystemTime(Date.now() + 6 * 60 * 1000)
    expect((await evaluate()).trusted).toBe(false)

    // The last CRL still counts when there is no newer one, until it expires
    delete served[CRL]
    vi.setSystemTime(Date.now() + 6 * 60 * 1000)
    expect((await evaluate()).trusted).toBe(false)
    vi.setSystemTime(Date.now() + 25 * HOUR_MS)
    expect(await evaluate()).toMatchObject({ trusted: true, reason: expect.stringContaining(UNCHECKED) })
  })

  test('lead to a refusal when only trusted verifiers are allowed', async () => {
    // The certificate of the verifier names no CRL, so another one is evaluated in its place
    const policy = {
      evaluate: ({ role }: { role: TrustRole }) => lists.evaluate({ role, x5c: [leaf, authority.certificate] }),
    }
    const options = { ...createMemoryStores(), crypto: webCrypto, requireTrustedVerifiers: true, trust: policy }
    const fetch = async (url: string, init?: RequestInit) => parties.app.fetch(new Request(url, init))
    const { url } = parties.createPresentationRequest({ signed: true })
    expect((await new Wallet({ ...options, fetch }).receiveRequest(url)).type).toBe('presentation')

    await useParties()
    served[CRL] = () => authority.revocationList({ revoked: [leaf] })
    await expect(
      new Wallet({ ...options, fetch }).receiveRequest(parties.createPresentationRequest({ signed: true }).url)
    ).rejects.toMatchObject({ code: 'untrusted', message: expect.stringContaining('Its certificate was revoked') })
  })
})
