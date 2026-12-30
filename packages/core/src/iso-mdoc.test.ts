import { createHash, createPrivateKey, generateKeyPairSync } from 'node:crypto'
import { cborEncode } from '@owf/mdoc'
import { createTestParties, decryptIsoMdocResponse, openHpke } from '@wallet/test-parties'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { isoMdocTranscript } from './mdoc.ts'
import { createMemoryStores, createMemoryTrustListCache } from './memory.ts'
import { matchDocuments } from './presentation.ts'
import { TrustLists } from './trust-lists.ts'
import type { StoredCredential } from './types.ts'
import { Wallet } from './wallet.ts'
import { webCrypto } from './webcrypto.ts'

const baseUrl = 'https://parties.example'
const PID = 'eu.europa.ec.eudi.pid.1'

type Parties = Awaited<ReturnType<typeof createTestParties>>
type Options = Parameters<Parties['createIsoMdocDcApiRequest']>[0]

let parties: Parties
let stores: ReturnType<typeof createMemoryStores>
let wallet: Wallet

const fetch: ConstructorParameters<typeof Wallet>[0]['fetch'] = async (url, init) =>
  parties.app.fetch(new Request(String(url), init as RequestInit))
const createWallet = (options: Partial<ConstructorParameters<typeof Wallet>[0]> = {}) =>
  new Wallet({ ...stores, crypto: webCrypto, fetch, ...options })

beforeEach(async () => {
  parties = await createTestParties({ baseUrl })
  stores = createMemoryStores()
  wallet = createWallet()
  for (const configurationId of ['pid', 'pid-mdoc'] as const) {
    await wallet.approve((await wallet.receiveRequest(parties.createOffer({ configurationId }))).id)
  }
})

const receive = async (options?: Options, origin = baseUrl) => {
  const { id, request } = await parties.createIsoMdocDcApiRequest(options)
  const view = await wallet.receiveDcApiRequest({ ...request, origin })
  if (view.type !== 'presentation') throw new Error('Not a presentation')
  return { id, view }
}
const approve = async (...[id, options]: Parameters<Wallet['approve']>) => {
  const result = await wallet.approve(id, options)
  if (result.type !== 'presentation' || !result.response) throw new Error('No response')
  return result.response
}
const present = async (options?: Options) => {
  const { id, view } = await receive(options)
  return { view, outcome: await parties.completeDcApi(id, (await approve(view.id)).data) }
}
const refused = (code: string, message: string) => ({ code, message: expect.stringContaining(message) })

describe('requests with the protocol org-iso-mdoc', () => {
  test.each([undefined, 'each', 'all'] as const)('are answered with an encrypted mdoc (signed: %s)', async (signed) => {
    const { id, view } = await receive({ signed })
    expect(view).toMatchObject({
      type: 'presentation',
      website: baseUrl,
      verifier: { identifier: `origin:${baseUrl}`, signed: signed !== undefined },
      satisfiable: true,
      choices: [[['document-1']]],
      queries: [
        {
          options: [
            { format: 'mso_mdoc', disclosedClaims: { [PID]: { given_name: 'Erika', birth_date: '1984-08-12' } } },
          ],
        },
      ],
    })
    expect(view.transactions).toBeUndefined()

    const response = await approve(view.id)
    expect(response).toEqual({ protocol: 'org-iso-mdoc', data: { response: expect.any(String) } })
    expect(await parties.completeDcApi(id, response.data)).toMatchObject({
      status: 'verified',
      claims: { given_name: 'Erika', birth_date: '1984-08-12' },
    })
    expect(await wallet.listHistory()).toMatchObject([{ type: 'presentation', status: 'completed' }, {}, {}])
  })

  test('use another copy each time', async () => {
    const keys = []
    for (let index = 0; index < 3; index++) {
      const { outcome } = await present()
      if (outcome.status !== 'verified') throw new Error('Not verified')
      keys.push(outcome.holderKey)
    }
    expect(new Set(keys).size).toBe(3)
  })

  test('are bound to the website that asked', async () => {
    const evil = 'https://evil.example'
    for (const signed of ['each', 'all'] as const) {
      await expect(receive({ signed }, evil)).rejects.toMatchObject(refused('invalid_request', 'Signature is invalid'))
    }
    const { id, view } = await receive({}, evil)
    expect(view).toMatchObject({ website: evil, verifier: { identifier: `origin:${evil}` } })
    expect(await parties.completeDcApi(id, (await approve(view.id)).data)).toMatchObject({ status: 'invalid' })
    await expect(receive({}, `${baseUrl}/`)).rejects.toMatchObject({ code: 'invalid_request' })
  })

  test('send nothing when the user declines', async () => {
    const { view } = await receive()
    await wallet.decline(view.id)
    expect(await wallet.listHistory()).toMatchObject([{ status: 'declined' }, {}, {}])
    await expect(wallet.approve(view.id)).rejects.toMatchObject({ code: 'request_not_found' })
  })

  test('can be answered from the database after they were received', async () => {
    const { id, view } = await receive({ signed: 'all' })
    const pending = await stores.storage.getRequest(view.id)
    // It is stored as JSON
    await stores.storage.saveRequest(JSON.parse(JSON.stringify(pending)))
    wallet = createWallet()
    expect(await parties.completeDcApi(id, (await approve(view.id)).data)).toMatchObject({ status: 'verified' })
  })
})

describe('the reader', () => {
  test.each(['each', 'all'] as const)('is refused with a wrong signature (%s)', async (signed) => {
    parties.faults.invalidRequestSignature = true
    await expect(receive({ signed })).rejects.toMatchObject(refused('invalid_request', 'Signature is invalid'))
  })

  test.each(['each', 'all'] as const)('has to be trusted when told to (%s)', async (signed) => {
    const withLists = (urls: string[]) =>
      createWallet({
        requireTrustedVerifiers: true,
        trust: new TrustLists({ urls, cache: createMemoryTrustListCache(), fetch, crypto: webCrypto }),
      })
    wallet = withLists([])
    await expect(receive({ signed })).rejects.toMatchObject({ code: 'untrusted' })
    wallet = withLists(parties.trustListUrls)
    await expect(receive()).rejects.toMatchObject({ code: 'untrusted' })
    expect((await receive({ signed })).view.verifier).toMatchObject({
      name: 'Test Verifier',
      signed: true,
      trust: { trusted: true },
    })
  })

  test('has to be the same for all documents', async () => {
    const { verifier, other } = parties.readers
    for (const documents of [
      [{ reader: verifier }, { reader: other }],
      [{ reader: verifier }, {}],
      [{}, { reader: verifier }],
    ]) {
      await expect(receive({ documents })).rejects.toMatchObject(refused('unsupported', 'same reader'))
    }
    // The signature over all of them counts, and not who else signed a part
    const { view } = await receive({ signed: 'all', documents: [{ reader: other }, {}] })
    expect(view.verifier.signed).toBe(true)
  })

  test('is refused with an expired certificate', async () => {
    const { request } = await parties.createIsoMdocDcApiRequest({ signed: 'each' })
    vi.useFakeTimers({ now: Date.now() + 2 * 365 * 24 * 60 * 60 * 1000, toFake: ['Date'] })
    try {
      await expect(wallet.receiveDcApiRequest({ ...request, origin: baseUrl })).rejects.toMatchObject(
        refused('invalid_request', 'expired')
      )
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('what is asked for', () => {
  test('is left out when the credential does not have it, and the user sees that', async () => {
    const { view, outcome } = await present({ documents: [{ elements: ['given_name', 'height'] }] })
    expect(view.queries[0]?.options[0]?.disclosedClaims).toEqual({ [PID]: { given_name: 'Erika' } })
    expect(outcome).toMatchObject({ status: 'verified', claims: { given_name: 'Erika' } })
    expect(outcome).not.toHaveProperty('claims.height')
  })

  test.each([
    ['nothing of it is there', { documents: [{ elements: ['height'] }] }],
    ['something is missing since version 1.1', { version: '1.1', documents: [{ elements: ['given_name', 'height'] }] }],
    ['another document is asked for', { documents: [{ docType: 'org.iso.18013.5.1.mDL' }] }],
    ['one of the documents is missing', { documents: [{}, { docType: 'org.iso.18013.5.1.mDL' }] }],
    ['the namespace has a name that every object has', { documents: [{ namespace: '__proto__' }] }],
    [
      'another issuer is asked for',
      {
        documents: [{ requestInfo: new Map([['issuerIdentifiers', [new Uint8Array(20)]]]) }],
      },
    ],
  ] satisfies [string, Options][])('can not be shared when %s', async (_, options) => {
    const { view } = await receive(options)
    expect(view).toMatchObject({ satisfiable: false, queries: [] })
    await expect(wallet.approve(view.id)).rejects.toMatchObject({ code: 'no_matching_credential' })
  })

  test('can be of the issuer that is asked for', async () => {
    const issuer = new Uint8Array(Buffer.from(parties.authorities.pid.keyIdentifier, 'base64url'))
    const requestInfo = new Map([['issuerIdentifiers', [issuer]]])
    expect((await present({ documents: [{ requestInfo }] })).outcome).toMatchObject({ status: 'verified' })
  })

  test('can be several documents', async () => {
    const documents = [{ elements: ['given_name'] }, { elements: ['age_over_18'] }]
    const { view, outcome } = await present({ documents, signed: 'each' })
    expect(view.choices).toEqual([[['document-1', 'document-2']]])
    expect(outcome).toMatchObject({
      presentations: [
        { id: 'document-1', claims: { given_name: 'Erika' } },
        { id: 'document-2', claims: { age_over_18: true } },
      ],
    })
  })

  test('can have alternatives, of which the user chooses', async () => {
    const { id, view } = await receive({
      version: '1.1',
      documents: [{ docType: 'org.iso.18013.5.1.mDL' }, { elements: ['given_name'] }, { elements: ['family_name'] }],
      useCases: [
        { mandatory: true, documentSets: [[0], [1], [2]] },
        { mandatory: false, documentSets: [[1]] },
      ],
      signed: 'all',
    })
    expect(view.choices).toEqual([[['document-2'], ['document-3']]])
    const outcome = await parties.completeDcApi(id, (await approve(view.id, { choices: [1] })).data)
    expect(outcome).toMatchObject({ status: 'verified', presentations: [{ claims: { family_name: 'Mustermann' } }] })
  })

  test('can be replaced by other elements that the website accepts', async () => {
    const alternatives = (elements: string[]) =>
      new Map([
        [
          'alternativeDataElements',
          [
            new Map<string, unknown>([
              ['requestedElement', [PID, 'age_over_21']],
              ['alternativeElementSets', elements.map((element) => [[PID, element]])],
            ]),
          ],
        ],
      ])
    const { view } = await receive({
      version: '1.1',
      documents: [{ elements: ['age_over_21'], requestInfo: alternatives(['age_in_years', 'birth_date']) }],
    })
    expect(view.queries[0]?.options[0]?.disclosedClaims).toEqual({ [PID]: { birth_date: '1984-08-12' } })
  })

  test('is refused when it needs something that is not supported', async () => {
    for (const requestInfo of [
      new Map([['transactionData', new Map()]]),
      new Map([['docFormat', 'mso_mdoc_zk']]),
      new Map([
        [
          'zkRequest',
          new Map<string, unknown>([
            ['systemSpecs', []],
            ['zkRequired', true],
          ]),
        ],
      ]),
    ] as Map<string, unknown>[]) {
      await expect(receive({ documents: [{ requestInfo }] })).rejects.toMatchObject({ code: 'unsupported' })
    }
  })

  test('is not sent when it is more than the website accepts', async () => {
    const { view } = await receive({ documents: [{ requestInfo: new Map([['maximumResponseSize', 100]]) }] })
    await expect(wallet.approve(view.id)).rejects.toMatchObject(refused('unsupported', '100 bytes'))
  })

  test('never comes from a credential without a key', () => {
    const credential = {
      id: 'a',
      format: 'mso_mdoc',
      type: PID,
      claims: { [PID]: { given_name: 'Erika' } },
      copies: [{ encoded: '', uses: 0 }],
    } as unknown as StoredCredential
    const element = { path: [PID, 'given_name'], alternatives: [] }
    const queries = [{ id: 'one', docType: PID, elements: [element], partial: true }]
    const match = (credential: StoredCredential) => matchDocuments({ queries, choices: [[['one']]] }, [credential])
    expect(match(credential)).toBeUndefined()
    expect(match({ ...credential, copies: [{ encoded: '', uses: 0, keyId: 'key' }] })).toBeDefined()
  })
})

describe('a request that is not valid', () => {
  const encode = (value: unknown) => Buffer.from(cborEncode(value)).toString('base64url')
  const send = async (change: Record<string, unknown>) => {
    const { request } = await parties.createIsoMdocDcApiRequest()
    return wallet.receiveDcApiRequest({ ...request, data: { ...request.data, ...change }, origin: baseUrl })
  }
  const info = (nonce: Uint8Array, x: Uint8Array, y: Uint8Array) =>
    encode([
      'dcapi',
      new Map<string, unknown>([
        ['nonce', nonce],
        [
          'recipientPublicKey',
          new Map<number, unknown>([
            [1, 2],
            [-1, 1],
            [-2, x],
            [-3, y],
          ]),
        ],
      ]),
    ])
  const { x = '', y = '' } = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' })
  const point = [new Uint8Array(Buffer.from(x, 'base64url')), new Uint8Array(Buffer.from(y, 'base64url'))] as const
  const nonce = new Uint8Array(16)

  test('can be sent with a good key', async () => {
    expect(await send({ encryptionInfo: info(nonce, ...point) })).toMatchObject({ satisfiable: true })
  })

  test.each<[string, Record<string, unknown>]>([
    ['no request', { deviceRequest: undefined }],
    ['no key', { encryptionInfo: undefined }],
    ['something else than text', { deviceRequest: { version: '1.0' } }],
    ['text that is not base64url', { deviceRequest: 'not base64!' }],
    ['JSON', { deviceRequest: Buffer.from('{"version":"1.0"}').toString('base64url') }],
    ['an empty text', { deviceRequest: '' }],
    ['CBOR that ends too early', { deviceRequest: 'omd2ZXJzaW9uYzEuMGtkb2NSZXF1' }],
    ['a list that says it is huge', { deviceRequest: Buffer.from('9bffffffffffffffff', 'hex').toString('base64url') }],
    ['deep nesting', { deviceRequest: Buffer.alloc(50_000, 0x81).toString('base64url') }],
    [
      'no documents',
      {
        deviceRequest: encode(
          new Map<string, unknown>([
            ['version', '1.0'],
            ['docRequests', []],
          ])
        ),
      },
    ],
    ['a short nonce', { encryptionInfo: info(new Uint8Array(8), ...point) }],
    ['a key that is not on the curve', { encryptionInfo: info(nonce, point[0], new Uint8Array(32).fill(1)) }],
    ['too much data', { deviceRequest: 'A'.repeat(200_000) }],
  ])('is refused: %s', async (_, change) => {
    await expect(send(change)).rejects.toMatchObject({ code: 'invalid_request' })
  })

  test('is refused with too many documents', async () => {
    const documents = Array.from({ length: 21 }, () => ({}))
    await expect(receive({ documents })).rejects.toMatchObject(refused('invalid_request', 'too many documents'))
  })
})

describe('test vectors', () => {
  const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
  const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, 'hex'))
  const privateKey = (d: string, point: Uint8Array) => {
    const part = (start: number) => Buffer.from(point.slice(start, start + 32)).toString('base64url')
    const key = { kty: 'EC', crv: 'P-256', d: Buffer.from(d, 'hex').toString('base64url'), x: part(1), y: part(33) }
    return createPrivateKey({ format: 'jwk', key })
  }

  // Shows that the check of the test verifier is right, and then that the wallet encrypts for it
  test('HPKE (RFC 9180 Appendix A.3.1)', async () => {
    const key = privateKey(
      'f3ce7fdae57e1a310d87f1ebbde6f328be0a99cdbcadf4d6589cf29de4b8ffd2',
      bytes(
        '04fe8c19ce0905191ebc298a9245792531f26f0cece2460639e8bc39cb7f706a826a779b4cf969b8a0e539c7f62fb3d30ad6aa8f80e30f1d128aafd68a2ce72ea0'
      )
    )
    const info = bytes('4f6465206f6e2061204772656369616e2055726e')
    const plaintext = bytes('4265617574792069732074727574682c20747275746820626561757479')
    const opened = openHpke({
      privateKey: key,
      enc: bytes(
        '04a92719c6195d5085104f469a8b9814d5838ff72b60501e2c4466e5e67b325ac98536d7b61a1af4b78e5b7f951c0900be863c403ce65c9bfcb9382657222d18c4'
      ),
      ciphertext: bytes('5ad590bb8baa577f8619db35a36311226a896e7342a6d836d8b7bcd2f20b6c7f9076ac232e3ab2523f39513434'),
      info,
      aad: bytes('436f756e742d30'),
    })
    expect(opened).toEqual(plaintext)

    const { kty = '', crv, x, y } = key.export({ format: 'jwk' })
    const sealed = await webCrypto.sealHpke({ recipientJwk: { kty, crv, x, y }, info, plaintext })
    expect(openHpke({ privateKey: key, ...sealed, info })).toEqual(plaintext)
    expect(() => openHpke({ privateKey: key, ...sealed, info: new Uint8Array() })).toThrow()
  })

  // This one and the next are from the test vectors of walt.id in openeudi/openid4vp (Apache-2.0)
  test('a complete exchange (ANNEXC-DETERMINISTIC-001)', async () => {
    const origin = 'https://verifier.example'
    const encryptionInfo =
      'gmVkY2FwaaJlbm9uY2VQAAECAwQFBgcICQoLDA0OD3JyZWNpcGllbnRQdWJsaWNLZXmkAQIgASFYILO0LJXwA8VAp7-rI9YIJvj1wfEQ122YdEjwxUFeYAFEIlgg0u68CgTFZk_nslWFmYhDMQQ6vdBNf2vwy3QHKI_80Js'
    const transcript = (await isoMdocTranscript({ origin, encryptionInfo }, webCrypto)).encode()
    expect(sha256(transcript)).toBe('564a34efc36b9b5a5ccafb6bf2e923cd96cc4a9c3712407f887d1e84d3bb58e4')

    const deviceResponse = decryptIsoMdocResponse(
      'gmVkY2FwaaJjZW5jWEEEG5gvoNUFmbbhxRtSl075PExgPLGtxDb9Hxu_VnVe03aaHuJ-vW219YofqLJJGUHZKgrrjcEmoLYT0ur35BJCBGpjaXBoZXJUZXh0WCXUGzq3WpzY3INchUZw8cbzbz8bWJueKZ4PLW0LEvhDmmQPAKOa',
      privateKey(
        '9baeb7b14495d7b69cbe751a98c7ee4ad36b41053da880fe00baa4bb5ce31372',
        bytes(
          `04${Buffer.from('s7QslfADxUCnv6sj1ggm-PXB8RDXbZh0SPDFQV5gAUQ', 'base64url').toString('hex')}${Buffer.from('0u68CgTFZk_nslWFmYhDMQQ6vdBNf2vwy3QHKI_80Js', 'base64url').toString('hex')}`
        )
      ),
      transcript
    )
    expect(sha256(deviceResponse)).toBe('61ddbf1dd2e26100520b569946be8415790ec2e35a789172436ed4ac15445581')
  })

  test('a request that the verifier of Multipaz signed (ANNEXC-REAL-001)', async () => {
    vi.useFakeTimers({ now: new Date('2025-12-15T09:05:00Z'), toFake: ['Date'] })
    try {
      const data = {
        deviceRequest:
          'omd2ZXJzaW9uYzEuMGtkb2NSZXF1ZXN0c4GibGl0ZW1zUmVxdWVzdNgYWEuiZ2RvY1R5cGV1b3JnLmlzby4xODAxMy41LjEubURMam5hbWVTcGFjZXOhcW9yZy5pc28uMTgwMTMuNS4xoWthZ2Vfb3Zlcl8xOPRqcmVhZGVyQXV0aIRDoQEooRghglkB-zCCAfcwggF9oAMCAQICAQEwCgYIKoZIzj0EAwMwNzELMAkGA1UEBgwCVVMxKDAmBgNVBAMMH3ZlcmlmaWVyLm11bHRpcGF6Lm9yZyBSZWFkZXIgQ0EwHhcNMjUxMjE1MDg1NzAwWhcNMjUxMjE1MDkxNzAwWjA9MTswOQYDVQQDDDJPV0YgTXVsdGlwYXogT25saW5lIFZlcmlmaWVyIFNpbmdsZS1Vc2UgUmVhZGVyIEtleTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABIZbD9fRadb0PrJAVDwDsYvq6m9UqLNOJsHl522vTY5v-8rvgYYvJy7eaJH7xRlmuG4YQjd8O3DkyDZHOL3NmiqjdDByMB8GA1UdIwQYMBaAFLGEOYUvSm7qv-pirbxR0IH3SIcpMA4GA1UdDwEB_wQEAwIHgDAgBgNVHREEGTAXghV2ZXJpZmllci5tdWx0aXBhei5vcmcwHQYDVR0OBBYEFPmHeAneZO9QCsq0N2-rBQ4HIHRHMAoGCCqGSM49BAMDA2gAMGUCMQDYMDnmwP8ZGPIoCg8vaCn_llaka4Hnbrh4-102v4MQZCnMnzNGEh-EFeJFuSuLajcCMDEdful9Gy86wbGLq4o3q31ZFegZTRE34JRxK_yVNN3AUigdAUHMXYSGZq0KKHegHVkCbTCCAmkwggHvoAMCAQICELc1LxQwii1AVkAGeFJwsOcwCgYIKoZIzj0EAwMwNzELMAkGA1UEBgwCVVMxKDAmBgNVBAMMH3ZlcmlmaWVyLm11bHRpcGF6Lm9yZyBSZWFkZXIgQ0EwHhcNMjUwNjE5MjIxNjMyWhcNMzAwNjE5MjIxNjMyWjA3MQswCQYDVQQGDAJVUzEoMCYGA1UEAwwfdmVyaWZpZXIubXVsdGlwYXoub3JnIFJlYWRlciBDQTB2MBAGByqGSM49AgEGBSuBBAAiA2IABGuqAswvK3x38FTpkH_N1shxEBRPB6yyvjcbLnyQ60hYDF44Ubz7d3yI5TMkQGn_eGNuVMfbV4PtvBM8wf8Ru6vD_xUPZzkiZMOHECVXQ_7nzeffblXX6dVEXRveVZ3LqKOBvzCBvDAOBgNVHQ8BAf8EBAMCAQYwEgYDVR0TAQH_BAgwBgEB_wIBADBWBgNVHR8ETzBNMEugSaBHhkVodHRwczovL2dpdGh1Yi5jb20vb3BlbndhbGxldC1mb3VuZGF0aW9uLWxhYnMvaWRlbnRpdHktY3JlZGVudGlhbC9jcmwwHQYDVR0OBBYEFLGEOYUvSm7qv-pirbxR0IH3SIcpMB8GA1UdIwQYMBaAFLGEOYUvSm7qv-pirbxR0IH3SIcpMAoGCCqGSM49BAMDA2gAMGUCMCofO7Cv3DG87nPTxb8okkXna9kaD9H7hStF_HXTqYuoRDDmqRy_xrP0AckTgqQ6ZAIxANsi0iQ2RLtRiPLgoQLAwWcCT7b-Sh1I6tVaaJOvUjZ_s829ZjaaponsvrXITwY2ZvZYQAjAbJUnf93Atx4gWtXhEKfzWIecKi9El8SwL3BfX8pHrEcj_6MgjcOJl_jMGh-RZQJWx4fai0VNNtv-PNn3C3k',
        encryptionInfo:
          'gmVkY2FwaaJlbm9uY2VQpug626n35A7Z-g8rdzLEX3JyZWNpcGllbnRQdWJsaWNLZXmkAQIgASFYIIMoajsjYmNws0yWVDjk1t-vUrIk7yCm2XdJuSLtqOR6IlgggIvmjRaDYottzHjFTr48jfeeUvv5oxqXVWoPcpumx7Y',
      }
      const request = { protocol: 'org-iso-mdoc', data }
      expect(await wallet.receiveDcApiRequest({ ...request, origin: 'https://verifier.multipaz.org' })).toMatchObject({
        verifier: { signed: true },
        satisfiable: false,
      })
      await expect(wallet.receiveDcApiRequest({ ...request, origin: baseUrl })).rejects.toMatchObject(
        refused('invalid_request', 'Signature is invalid')
      )
    } finally {
      vi.useRealTimers()
    }
  })
})
