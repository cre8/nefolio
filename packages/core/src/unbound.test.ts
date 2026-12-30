import {
  type ConfigurationId,
  createTestParties,
  DEFAULT_DCQL_QUERY,
  MDOC_DCQL_QUERY,
  PAYMENT,
  withMultiple,
  withoutHolderBinding,
} from '@wallet/test-parties'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { createMemoryStores } from './memory.ts'
import { Wallet } from './wallet.ts'
import { webCrypto } from './webcrypto.ts'

/** Credentials that are not bound to a key of the wallet, so that anyone with a copy could use them. */

const baseUrl = 'https://parties.example'
const ANY = withoutHolderBinding(DEFAULT_DCQL_QUERY)

let parties: Awaited<ReturnType<typeof createTestParties>>
let stores: ReturnType<typeof createMemoryStores>
let wallet: Wallet
let requests: { path: string; body: string }[]

beforeEach(async () => {
  parties = await createTestParties({ baseUrl })
  stores = createMemoryStores()
  requests = []
  wallet = new Wallet({
    ...stores,
    crypto: webCrypto,
    fetch: async (url, init) => {
      const request = new Request(String(url), init as RequestInit)
      requests.push({ path: new URL(request.url).pathname, body: await request.clone().text() })
      return parties.app.fetch(request)
    },
  })
})

const receive = async (configurationId: ConfigurationId = 'pid-unbound') => {
  const offer = await wallet.receiveRequest(parties.createOffer({ configurationId }))
  await wallet.approve(offer.id)
  return (await wallet.listCredentials()).find(({ unbound = false }) => unbound === (configurationId === 'pid-unbound'))
}
const ask = async (options: Parameters<typeof parties.createPresentationRequest>[0] = {}) => {
  const { id, url } = parties.createPresentationRequest({ dcqlQuery: ANY, ...options })
  const view = await wallet.receiveRequest(url)
  if (view.type !== 'presentation') throw new Error('Not a presentation request')
  return { id, view }
}
const present = async (options?: Parameters<typeof ask>[0]) => {
  const { id, view } = await ask(options)
  await wallet.approve(view.id)
  return parties.outcome(id)
}

describe('issuance', () => {
  test('warns in the offer, and requests one copy without a proof', async () => {
    const offer = await wallet.receiveRequest(parties.createOffer({ configurationId: 'pid-unbound' }))
    expect(offer).toMatchObject({ credentials: [{ configurationId: 'pid-unbound', unbound: true }] })
    await wallet.approve(offer.id)

    expect(await wallet.listCredentials()).toMatchObject([
      { unbound: true, unusedCopies: 1, claims: { given_name: 'Erika' } },
    ])
    expect(requests.some(({ path }) => path === '/issuer/nonce')).toBe(false)
    const sent = requests.filter(({ path }) => path === '/issuer/credential')
    expect(sent.map(({ body }) => JSON.parse(body))).toEqual([{ credential_configuration_id: 'pid-unbound' }])
    expect(stores.keyCount()).toBe(0)
    expect(parties.notifications).toEqual([{ event: 'credential_accepted' }])
  })

  test('says nothing about credentials that are bound to a key', async () => {
    const offer = await wallet.receiveRequest(parties.createOffer())
    if (offer.type !== 'offer') throw new Error('Not an offer')
    expect(offer.credentials[0]?.unbound).toBeUndefined()
    const credential = await receive('pid')
    expect(credential?.unbound).toBeUndefined()
    expect((await ask()).view.queries[0]?.options[0]?.unbound).toBeUndefined()
  })

  test.each([
    ['pid', 'omitKey', 'not bound to a key it was requested for'],
    ['pid-unbound', 'bindToWrongKey', 'bound to a key that this wallet does not have'],
  ] as const)('refuses %s with the fault %s', async (configurationId, fault, message) => {
    parties.faults[fault] = true
    await expect(receive(configurationId)).rejects.toMatchObject({
      code: 'issuer_error',
      message: expect.stringContaining(message),
    })
    expect(await wallet.listCredentials()).toEqual([])
    expect(stores.keyCount()).toBe(0)
    expect(parties.notifications).toMatchObject([{ event: 'credential_failure' }])
  })

  test('refuses an mdoc without a key before anything is sent', async () => {
    parties.settings.keyBinding = false
    await expect(wallet.receiveRequest(parties.createOffer({ configurationId: 'pid-mdoc' }))).rejects.toMatchObject({
      code: 'unsupported',
      message: expect.stringContaining('an mdoc always needs'),
    })
  })

  test('can be deferred', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const offer = await wallet.receiveRequest(
        parties.createOffer({ configurationId: 'pid-unbound', deferSeconds: 1 })
      )
      expect(await wallet.approve(offer.id)).toMatchObject({ credentials: [], deferred: [{}] })
      // Only the one that the access token is bound to
      expect(stores.keyCount()).toBe(1)
      vi.setSystemTime(Date.now() + 6000)
      expect(await wallet.checkDeferred()).toEqual({ changed: true, deferred: [] })
    } finally {
      vi.useRealTimers()
    }
    expect(await wallet.listCredentials()).toMatchObject([{ unbound: true, unusedCopies: 1 }])
    expect(stores.keyCount()).toBe(0)
  })

  test.each([
    ['pid', 'omitKey'],
    ['pid-unbound', 'bindToWrongKey'],
  ] as const)('refuses a deferred %s with the fault %s', async (configurationId, fault) => {
    parties.faults[fault] = true
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const offer = await wallet.receiveRequest(parties.createOffer({ configurationId, deferSeconds: 1 }))
      await wallet.approve(offer.id)
      vi.setSystemTime(Date.now() + 6000)
      expect(await wallet.checkDeferred()).toEqual({ changed: true, deferred: [] })
    } finally {
      vi.useRealTimers()
    }
    expect(await wallet.listCredentials()).toEqual([])
    expect(await wallet.listHistory()).toMatchObject([{ status: 'failed' }])
    expect(stores.keyCount()).toBe(0)
  })
})

describe('renewal', () => {
  beforeEach(() => {
    parties.settings.refreshTokens = true
  })

  test('replaces the copy, and only when it is asked for', async () => {
    const credential = await receive()
    expect(credential).toMatchObject({ renewable: true })
    // The one that the refresh token is bound to
    expect(stores.keyCount()).toBe(1)
    await present()
    expect(await wallet.listCredentials()).toMatchObject([{ unusedCopies: 1 }])
    expect(await wallet.renewCredential(credential?.id ?? '')).toMatchObject({ unbound: true, unusedCopies: 1 })
    expect(await present()).toMatchObject({ status: 'verified' })
    await wallet.deleteCredential(credential?.id ?? '')
    expect(stores.keyCount()).toBe(0)
  })

  test('does not replace a bound credential with one that is not', async () => {
    const credential = await receive('pid')
    parties.settings.keyBinding = false
    await expect(wallet.renewCredential(credential?.id ?? '')).rejects.toMatchObject({
      code: 'unsupported',
      message: expect.stringContaining('no longer ties'),
    })
    expect(await wallet.listCredentials()).toEqual([credential])
    // The refresh token was not used up
    parties.settings.keyBinding = true
    await wallet.renewCredential(credential?.id ?? '')
  })

  test('does not share another copy than the one that was shown', async () => {
    const credential = await receive()
    const { id, view } = await ask()
    const { updateCredential } = stores.storage
    stores.storage.updateCredential = async (...args) => {
      stores.storage.updateCredential = updateCredential
      await wallet.renewCredential(credential?.id ?? '')
      return updateCredential(...args)
    }
    await expect(wallet.approve(view.id)).rejects.toThrow('just changed')
    expect(parties.outcome(id)).toEqual({ status: 'pending' })
  })
})

describe('presentation', () => {
  test('is not offered to a verifier that requires a key', async () => {
    await receive()
    expect((await ask({ dcqlQuery: DEFAULT_DCQL_QUERY })).view).toMatchObject({ satisfiable: false })
    await receive('pid')
    const { view } = await ask({ dcqlQuery: DEFAULT_DCQL_QUERY })
    expect(view.queries[0]?.options).toMatchObject([{ name: 'Test PID' }])
  })

  test.each(['direct_post', 'direct_post.jwt'] as const)(
    'is shared again and again without a proof (%s)',
    async (mode) => {
      await receive()
      const { view } = await ask()
      expect(view.queries[0]?.options).toMatchObject([
        { unbound: true, disclosedClaims: { given_name: 'Erika', birthdate: '1984-08-12' } },
      ])
      for (let index = 0; index < 3; index++) {
        const outcome = await present({ responseMode: mode })
        expect(outcome).toMatchObject({
          status: 'verified',
          claims: { given_name: 'Erika', birthdate: '1984-08-12' },
        })
        expect(outcome).not.toHaveProperty('keyBinding')
      }
      expect(await wallet.listCredentials()).toMatchObject([{ unusedCopies: 1 }])
    }
  )

  test('works over the Digital Credentials API', async () => {
    await receive()
    const { id, request } = await parties.createDcApiRequest({ dcqlQuery: ANY, signed: true })
    const view = await wallet.receiveDcApiRequest({ ...request, origin: baseUrl })
    const result = await wallet.approve(view.id)
    if (result.type !== 'presentation' || !result.response) throw new Error('No response')
    expect(await parties.completeDcApi(id, result.response.data)).toMatchObject({ status: 'verified' })
  })

  test('a bound credential still proves its key when that is not required', async () => {
    await receive('pid')
    expect(await present()).toMatchObject({
      status: 'verified',
      holderKey: expect.any(String),
      keyBinding: { nonce: expect.any(String) },
    })
    expect(await wallet.listCredentials()).toMatchObject([{ unusedCopies: 2 }])
  })

  test('an mdoc still proves its key when that is not required', async () => {
    await receive('pid-mdoc')
    expect(await present({ dcqlQuery: withoutHolderBinding(MDOC_DCQL_QUERY) })).toMatchObject({
      status: 'verified',
      holderKey: expect.any(String),
    })
  })

  test('can be shared together with others', async () => {
    for (const id of ['pid-unbound', 'pid-unbound', 'pid'] as const) await receive(id)
    const { id, view } = await ask({ dcqlQuery: withMultiple(ANY) })
    const pid = view.queries[0]?.options.map(({ credentialId }) => credentialId) ?? []
    await wallet.approve(view.id, { selection: { pid } })
    const outcome = parties.outcome(id)
    if (outcome.status !== 'verified') throw new Error('Not verified')
    expect(outcome.presentations.filter(({ keyBinding }) => keyBinding)).toHaveLength(1)
    expect(outcome.presentations).toHaveLength(3)
  })

  test('never confirms a transaction', async () => {
    await receive()
    expect((await ask({ dcqlQuery: DEFAULT_DCQL_QUERY, transactionData: [PAYMENT] })).view.satisfiable).toBe(false)
    // OpenID4VP refuses such a request, also when there is a credential with a key
    await receive('pid')
    await expect(ask({ transactionData: [PAYMENT] })).rejects.toMatchObject({ code: 'invalid_request' })
    const [bound] = DEFAULT_DCQL_QUERY.credentials
    const [any] = ANY.credentials
    const dcqlQuery = { credentials: [bound, { ...any, id: 'other' }] }
    const { view } = await ask({ dcqlQuery, transactionData: [PAYMENT] })
    expect(view.queries.map(({ options }) => options.length)).toEqual([1, 2])
    await expect(
      ask({ dcqlQuery, transactionData: [{ ...PAYMENT, credential_ids: ['pid', 'other'] }] })
    ).rejects.toMatchObject({ code: 'invalid_request' })
  })
})
