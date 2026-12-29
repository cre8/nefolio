import { type ConfigurationId, createTestParties, DEFAULT_DCQL_QUERY, MDOC_DCQL_QUERY } from '@wallet/test-parties'
import { beforeEach, describe, expect, test } from 'vitest'
import { createMemoryStores } from './memory.ts'
import { Wallet } from './wallet.ts'
import { webCrypto } from './webcrypto.ts'

const baseUrl = 'https://parties.example'

let parties: Awaited<ReturnType<typeof createTestParties>>
let stores: ReturnType<typeof createMemoryStores>
let wallet: Wallet

beforeEach(async () => {
  parties = await createTestParties({ baseUrl })
  stores = createMemoryStores()
  wallet = new Wallet({
    ...stores,
    crypto: webCrypto,
    fetch: async (url, init) => parties.app.fetch(new Request(String(url), init as RequestInit)),
  })
})

const receivePid = async (configurationId?: ConfigurationId) => {
  const offer = await wallet.receiveRequest(parties.createOffer({ configurationId }))
  return wallet.approve(offer.id)
}

describe('issuance', () => {
  test('shows the offer, and receives a batch bound to distinct keys', async () => {
    const offer = await wallet.receiveRequest(parties.createOffer())
    expect(offer).toMatchObject({
      type: 'offer',
      issuer: { identifier: `${baseUrl}/issuer`, name: 'Test PID Issuer', trust: { trusted: false } },
      credentials: [{ configurationId: 'pid', name: 'Test PID' }],
    })
    expect(await wallet.listCredentials()).toEqual([])

    await wallet.approve(offer.id)
    expect(await wallet.listCredentials()).toMatchObject([
      {
        name: 'Test PID',
        format: 'dc+sd-jwt',
        type: 'urn:eudi:pid:1',
        claims: { given_name: 'Erika', family_name: 'Mustermann', nationalities: ['DE'] },
        unusedCopies: 3,
      },
    ])
    // One per copy: the key of the DPoP proofs is not kept
    expect(stores.keyCount()).toBe(3)
  })

  test('can be retried after a wrong transaction code', async () => {
    const offer = await wallet.receiveRequest(parties.createOffer({ txCode: '1234' }))
    expect(offer).toMatchObject({ txCode: { inputMode: 'numeric', length: 4 } })

    await expect(wallet.approve(offer.id, { txCode: '0000' })).rejects.toMatchObject({ code: 'issuer_error' })
    expect(stores.keyCount()).toBe(0)
    await wallet.approve(offer.id, { txCode: '1234' })
    expect(await wallet.listCredentials()).toHaveLength(1)
  })

  test.each(['bindToWrongKey', 'invalidSignature'] as const)('rejects a credential with %s', async (fault) => {
    parties.faults[fault] = true
    await expect(receivePid()).rejects.toMatchObject({ code: 'issuer_error' })
    expect(await wallet.listCredentials()).toEqual([])
    expect(stores.keyCount()).toBe(0)
  })

  test('deletes the keys with the credential', async () => {
    await receivePid()
    const [credential] = await wallet.listCredentials()
    await wallet.deleteCredential(credential?.id ?? '')
    expect(await wallet.listCredentials()).toEqual([])
    expect(stores.keyCount()).toBe(0)
  })
})

describe('presentation', () => {
  test.each(['direct_post', 'direct_post.jwt'] as const)('discloses only what was asked for (%s)', async (mode) => {
    await receivePid()
    const { id, url } = parties.createPresentationRequest({ responseMode: mode })

    const request = await wallet.receiveRequest(url)
    const disclosed = { given_name: 'Erika', birthdate: '1984-08-12' }
    expect(request).toMatchObject({
      type: 'presentation',
      satisfiable: true,
      verifier: { name: 'Test Verifier', signed: false, trust: { trusted: false } },
    })
    expect(request.type === 'presentation' && request.queries[0]?.options[0]?.disclosedClaims).toEqual(disclosed)
    expect(parties.outcome(id)).toEqual({ status: 'pending' })

    expect(await wallet.approve(request.id)).toEqual({
      type: 'presentation',
      redirectUri: `${baseUrl}/verifier/result/${id}`,
    })
    expect(parties.outcome(id)).toEqual({
      status: 'verified',
      claims: disclosed,
      encrypted: mode === 'direct_post.jwt',
      holderKey: expect.any(String),
    })
  })

  test('verifies a signed request, and identifies the verifier by its certificate', async () => {
    await receivePid()
    const { id, url } = parties.createPresentationRequest({ signed: true })
    const request = await wallet.receiveRequest(url)
    expect(request).toMatchObject({
      // Self-signed, so the signature says nothing about who the verifier is
      verifier: { identifier: 'x509_san_dns:parties.example', signed: true, trust: { trusted: false } },
    })
    await wallet.approve(request.id)
    expect(parties.outcome(id)).toMatchObject({ status: 'verified', encrypted: true })
  })

  test('rejects a request with an invalid signature', async () => {
    parties.faults.invalidRequestSignature = true
    const { url } = parties.createPresentationRequest({ signed: true })
    await expect(wallet.receiveRequest(url)).rejects.toMatchObject({ code: 'invalid_request' })
  })

  test('uses another copy for each presentation', async () => {
    await receivePid()
    const holderKeys = []
    for (let index = 0; index < 3; index++) {
      const { id, url } = parties.createPresentationRequest()
      await wallet.approve((await wallet.receiveRequest(url)).id)
      const outcome = parties.outcome(id)
      holderKeys.push(outcome.status === 'verified' && outcome.holderKey)
    }
    expect(new Set(holderKeys).size).toBe(3)
    expect(await wallet.listCredentials()).toMatchObject([{ unusedCopies: 0 }])
  })

  test('can only be approved once', async () => {
    await receivePid()
    const request = await wallet.receiveRequest(parties.createPresentationRequest().url)
    await wallet.approve(request.id)
    await expect(wallet.approve(request.id)).rejects.toMatchObject({ code: 'request_not_found' })
  })

  test('tells the verifier that the user declined', async () => {
    await receivePid()
    const { id, url } = parties.createPresentationRequest()
    await wallet.decline((await wallet.receiveRequest(url)).id)
    expect(parties.outcome(id)).toEqual({ status: 'declined', error: 'access_denied' })
  })

  test('shows when no credential matches', async () => {
    const request = await wallet.receiveRequest(parties.createPresentationRequest().url)
    expect(request).toMatchObject({ satisfiable: false, queries: [] })
    await expect(wallet.approve(request.id)).rejects.toMatchObject({ code: 'no_matching_credential' })
  })

  test('leaves out optional credential sets', async () => {
    await receivePid()
    const [pid] = DEFAULT_DCQL_QUERY.credentials
    const { url } = parties.createPresentationRequest({
      dcqlQuery: {
        credentials: [pid, { ...pid, id: 'extra', claims: [{ path: ['family_name'] }] }],
        credential_sets: [{ options: [['pid']] }, { options: [['extra']], required: false }],
      },
    })
    const request = await wallet.receiveRequest(url)
    expect(request.type === 'presentation' && request.queries.map(({ queryId }) => queryId)).toEqual(['pid'])
  })

  test('rejects transaction data, which it can not show or sign', async () => {
    const { url } = parties.createPresentationRequest({
      extraParams: {
        transaction_data: [
          Buffer.from(JSON.stringify({ type: 'payment', credential_ids: ['pid'] })).toString('base64url'),
        ],
      },
    })
    await expect(wallet.receiveRequest(url)).rejects.toMatchObject({ code: 'unsupported' })
  })
})

describe('mdoc', () => {
  const namespace = 'eu.europa.ec.eudi.pid.1'

  const present = async (options: Parameters<typeof parties.createPresentationRequest>[0]) => {
    const { id, url } = parties.createPresentationRequest({ dcqlQuery: MDOC_DCQL_QUERY, ...options })
    const request = await wallet.receiveRequest(url)
    if (request.type !== 'presentation') throw new Error('Not a presentation request')
    await wallet.approve(request.id)
    return { request, outcome: parties.outcome(id) }
  }

  test('receives a batch, with claims as JSON grouped by namespace', async () => {
    await receivePid('pid-mdoc')
    expect(await wallet.listCredentials()).toMatchObject([
      {
        name: 'Test PID (mdoc)',
        format: 'mso_mdoc',
        type: namespace,
        claims: {
          [namespace]: {
            given_name: 'Erika',
            birth_date: '1984-08-12',
            nationality: ['DE'],
            age_over_18: true,
            portrait: expect.stringMatching(/^data:image\/png;base64,/),
          },
        },
        unusedCopies: 3,
      },
    ])
    expect(stores.keyCount()).toBe(3)
  })

  test.each(['bindToWrongKey', 'invalidSignature'] as const)('rejects a credential with %s', async (fault) => {
    parties.faults[fault] = true
    await expect(receivePid('pid-mdoc')).rejects.toMatchObject({ code: 'issuer_error' })
    expect(await wallet.listCredentials()).toEqual([])
    expect(stores.keyCount()).toBe(0)
  })

  test.each([
    { responseMode: 'direct_post' },
    { responseMode: 'direct_post.jwt' },
    { responseMode: 'direct_post.jwt', signed: true },
  ] as const)('discloses only what was asked for (%o)', async (options) => {
    await receivePid('pid-mdoc')
    const { request, outcome } = await present(options)
    const disclosed = { given_name: 'Erika', birth_date: '1984-08-12' }
    expect(request.queries[0]?.options[0]?.disclosedClaims).toEqual({ [namespace]: disclosed })
    expect(outcome).toEqual({
      status: 'verified',
      claims: disclosed,
      encrypted: options.responseMode === 'direct_post.jwt',
      holderKey: expect.any(String),
    })
  })

  test('discloses nothing when the verifier asks for no claims', async () => {
    await receivePid('pid-mdoc')
    const { request, outcome } = await present({
      dcqlQuery: { credentials: [{ id: 'pid', format: 'mso_mdoc', meta: { doctype_value: namespace } }] },
    })
    expect(request.queries[0]?.options[0]?.disclosedClaims).toEqual({})
    expect(outcome).toMatchObject({ status: 'verified', claims: {} })
  })

  test('matches the value of a claim', async () => {
    await receivePid('pid-mdoc')
    const query = (value: string) => ({
      credentials: [
        {
          id: 'pid',
          format: 'mso_mdoc',
          meta: { doctype_value: namespace },
          claims: [{ path: [namespace, 'given_name'], values: [value] }],
        },
      ],
    })
    for (const [value, satisfiable] of [
      ['Erika', true],
      ['Max', false],
    ] as const) {
      const { url } = parties.createPresentationRequest({ dcqlQuery: query(value) })
      expect(await wallet.receiveRequest(url)).toMatchObject({ satisfiable })
    }
  })

  test('answers a request with the format the verifier asked for', async () => {
    await receivePid()
    await receivePid('pid-mdoc')
    for (const [dcqlQuery, format] of [
      [DEFAULT_DCQL_QUERY, 'dc+sd-jwt'],
      [MDOC_DCQL_QUERY, 'mso_mdoc'],
    ] as const) {
      const { request, outcome } = await present({ dcqlQuery })
      expect(request.queries[0]?.options.map((option) => option.format)).toEqual([format])
      expect(outcome).toMatchObject({ status: 'verified' })
    }
  })
})

test.each(['hello', 'https://example.com/?foo=bar'])('rejects %s, which is not a request', async (input) => {
  await expect(wallet.receiveRequest(input)).rejects.toMatchObject({ code: 'invalid_request' })
})
