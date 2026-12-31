import {
  type ConfigurationId,
  createTestParties,
  DEFAULT_DCQL_QUERY,
  MDOC_DCQL_QUERY,
  PAYMENT,
  withMultiple,
} from '@wallet/test-parties'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { createMemoryStores } from './memory.ts'
import { createWalletProviderIdentity, TestWalletProvider } from './provider.ts'
import { Wallet } from './wallet.ts'
import { webCrypto } from './webcrypto.ts'

const baseUrl = 'https://parties.example'

let parties: Awaited<ReturnType<typeof createTestParties>>
let stores: ReturnType<typeof createMemoryStores>
let wallet: Wallet
let online: boolean

beforeEach(async () => {
  parties = await createTestParties({ baseUrl })
  stores = createMemoryStores()
  online = true
  wallet = new Wallet({
    ...stores,
    crypto: webCrypto,
    fetch: async (url, init) => {
      if (!online) throw new TypeError('fetch failed')
      return parties.app.fetch(new Request(String(url), init as RequestInit))
    },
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
    expect(parties.notifications).toEqual([{ event: 'credential_accepted' }])
  })

  test('keeps the credential when the issuer does not accept the notification', async () => {
    parties.faults.rejectNotifications = true
    await receivePid()
    expect(await wallet.listCredentials()).toHaveLength(1)
    expect(parties.notifications).toEqual([])
  })

  test('tells the issuer when the credential could not be saved', async () => {
    stores.storage.saveCredential = async () => {
      throw new Error('Disk full')
    }
    await expect(receivePid()).rejects.toThrow('Disk full')
    expect(stores.keyCount()).toBe(0)
    expect(parties.notifications).toEqual([
      { event: 'credential_failure', event_description: 'The credential could not be saved' },
    ])
  })

  test('sends no notification when the user declines, as nothing was issued', async () => {
    const offer = await wallet.receiveRequest(parties.createOffer())
    await wallet.decline(offer.id)
    expect(parties.notifications).toEqual([])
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
    expect(parties.notifications).toEqual([
      { event: 'credential_failure', event_description: expect.stringMatching(/.+/) },
    ])
  })

  test('deletes the keys with the credential', async () => {
    await receivePid()
    const [credential] = await wallet.listCredentials()
    await wallet.deleteCredential(credential?.id ?? '')
    expect(await wallet.listCredentials()).toEqual([])
    expect(stores.keyCount()).toBe(0)
    // OpenID4VCI has no event for deleting a credential that was accepted
    expect(parties.notifications).toEqual([{ event: 'credential_accepted' }])
  })
})

describe('renewal', () => {
  const verify = async () => {
    const { url } = await parties.createPresentationRequest()
    return wallet.approve((await wallet.receiveRequest(url)).id)
  }

  test('gets new copies, more than once', async () => {
    parties.settings.refreshTokens = true
    await receivePid()
    const [received] = await wallet.listCredentials()
    expect(received).toMatchObject({ renewable: true, unusedCopies: 3 })
    // The token is a secret of the server
    expect(received).not.toHaveProperty('refresh')
    // One is for the renewal
    expect(stores.keyCount()).toBe(4)

    for (let round = 0; round < 2; round++) {
      await verify()
      expect(await wallet.listCredentials()).toMatchObject([{ unusedCopies: 2 }])
      const renewed = await wallet.renewCredential(received?.id ?? '')
      expect(renewed).toMatchObject({ id: received?.id, createdAt: received?.createdAt, unusedCopies: 3 })
      expect(renewed.renewedAt).toBeGreaterThan(0)
    }
    await verify()
    expect(stores.keyCount()).toBe(4)
    expect((await wallet.listHistory()).filter(({ renewed }) => renewed)).toHaveLength(2)
    expect(parties.notifications.map(({ event }) => event)).toEqual(Array(3).fill('credential_accepted'))

    await wallet.deleteCredential(received?.id ?? '')
    expect(stores.keyCount()).toBe(0)
  })

  test('keeps the credential when the new one is not valid, and can be tried again', async () => {
    parties.settings.refreshTokens = true
    await receivePid()
    const [before] = await wallet.listCredentials()
    parties.faults.invalidSignature = true
    await expect(wallet.renewCredential(before?.id ?? '')).rejects.toMatchObject({ code: 'issuer_error' })
    expect(await wallet.listCredentials()).toEqual([before])
    expect(stores.keyCount()).toBe(4)
    expect(parties.notifications.at(-1)).toMatchObject({ event: 'credential_failure' })

    // The issuer replaced the refresh token already
    parties.faults.invalidSignature = false
    await wallet.renewCredential(before?.id ?? '')
    await verify()
  })

  test('says when the issuer does not allow it any more', async () => {
    parties.settings.refreshTokens = true
    await receivePid()
    const [credential] = await wallet.listCredentials()
    parties.settings.refreshTokens = false
    await expect(wallet.renewCredential(credential?.id ?? '')).rejects.toThrow(
      'does not give access to this credential any more'
    )
    await verify()
  })

  test('does not bring back a credential that was deleted while it was renewed', async () => {
    parties.settings.refreshTokens = true
    await receivePid()
    const [credential] = await wallet.listCredentials()
    const { updateCredential } = stores.storage
    let updates = 0
    stores.storage.updateCredential = async (id, change) => {
      // The first is for the new refresh token
      if (++updates === 2) await wallet.deleteCredential(id)
      return updateCredential(id, change)
    }
    await expect(wallet.renewCredential(credential?.id ?? '')).rejects.toThrow('was deleted')
    expect(await wallet.listCredentials()).toEqual([])
    expect(stores.keyCount()).toBe(0)
    expect(parties.notifications).toEqual([
      { event: 'credential_accepted' },
      { event: 'credential_deleted', event_description: 'The user no longer wants the credential' },
    ])
  })

  test('reports a failure when the renewed credential could not be saved', async () => {
    parties.settings.refreshTokens = true
    await receivePid()
    const [credential] = await wallet.listCredentials()
    const { updateCredential } = stores.storage
    let updates = 0
    stores.storage.updateCredential = async (id, change) => {
      if (++updates === 2) throw new Error('Disk full')
      return updateCredential(id, change)
    }
    await expect(wallet.renewCredential(credential?.id ?? '')).rejects.toThrow('Disk full')
    expect(parties.notifications.at(-1)).toMatchObject({ event: 'credential_failure' })
    expect(stores.keyCount()).toBe(4)
  })

  test('needs a refresh token', async () => {
    await receivePid()
    const [credential] = await wallet.listCredentials()
    expect(credential).toMatchObject({ renewable: false })
    await expect(wallet.renewCredential(credential?.id ?? '')).rejects.toMatchObject({ code: 'unsupported' })
    await expect(wallet.renewCredential('other')).rejects.toMatchObject({ code: 'request_not_found' })
  })
})

describe('encryption', () => {
  test.each(['pid', 'pid-mdoc'] as const)('requires encrypted requests and responses for %s', async (id) => {
    parties.settings.encryption = 'required'
    await receivePid(id)
    expect(parties.credentialRequests).toEqual([{ encrypted: true, responseEncrypted: true }])
    expect(await wallet.listCredentials()).toHaveLength(1)
  })

  test('is used when the issuer only supports it, and not otherwise', async () => {
    await receivePid()
    parties.settings.encryption = 'supported'
    await receivePid()
    expect(parties.credentialRequests.map(({ responseEncrypted }) => responseEncrypted)).toEqual([false, true])
  })

  test('refuses a response that is not encrypted', async () => {
    parties.settings.encryption = 'supported'
    parties.faults.plainCredentialResponse = true
    await expect(receivePid()).rejects.toMatchObject({ code: 'issuer_error' })
    expect(await wallet.listCredentials()).toEqual([])
    expect(stores.keyCount()).toBe(0)
  })
})

describe('deferred issuance', () => {
  const DAYS = 24 * 60 * 60
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    return () => vi.useRealTimers()
  })
  const wait = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000)
  const requestPid = async (deferSeconds = 10 * DAYS, configurationId?: ConfigurationId) => {
    const offer = await wallet.receiveRequest(parties.createOffer({ deferSeconds, configurationId }))
    return wallet.approve(offer.id)
  }

  test.each(['pid', 'pid-mdoc'] as const)('receives %s once it is ready', async (configurationId) => {
    parties.settings.encryption = 'required'
    const result = await requestPid(12, configurationId)
    expect(result).toMatchObject({
      credentials: [],
      deferred: [{ name: expect.stringContaining('Test PID'), issuerName: 'Test PID Issuer', renewal: false }],
    })
    // The tokens are secrets of the server
    expect(JSON.stringify(result)).not.toMatch(/token|transactionId|instanceKey/)
    expect(await wallet.listHistory()).toMatchObject([{ status: 'pending' }])
    // Three for the copies, and the one that the access token is bound to
    expect(stores.keyCount()).toBe(4)

    // The issuer asked to wait for 5 seconds
    expect(await wallet.checkDeferred()).toMatchObject({ changed: false, deferred: [{}] })
    expect(parties.credentialRequests).toHaveLength(1)
    wait(6)
    expect(await wallet.checkDeferred()).toMatchObject({ changed: false, deferred: [{}] })
    expect(parties.credentialRequests).toHaveLength(2)

    wait(7)
    expect(await wallet.checkDeferred()).toEqual({ changed: true, deferred: [] })
    expect(await wallet.listCredentials()).toMatchObject([{ unusedCopies: 3 }])
    expect(await wallet.listHistory()).toMatchObject([{ status: 'completed', type: 'issuance' }])
    expect(parties.notifications).toEqual([{ event: 'credential_accepted' }])
    expect(parties.credentialRequests.every(({ responseEncrypted }) => responseEncrypted)).toBe(true)
    expect(stores.keyCount()).toBe(3)
  })

  test('asks only once when it is checked twice at the same time', async () => {
    await requestPid(1)
    wait(6)
    const results = await Promise.all([wallet.checkDeferred(), wallet.checkDeferred()])
    expect(results.filter(({ changed }) => changed)).toHaveLength(1)
    expect(await wallet.listCredentials()).toHaveLength(1)
    expect(await wallet.listHistory()).toMatchObject([{ status: 'completed' }])
  })

  test('requests one copy when the issuer does not defer batches', async () => {
    parties.settings.deferOneByOne = true
    await requestPid(1)
    expect(stores.keyCount()).toBe(2)
    wait(6)
    await wallet.checkDeferred()
    expect(await wallet.listCredentials()).toMatchObject([{ unusedCopies: 1 }])
  })

  test('gets a new access token when it takes long, and can renew the credential later', async () => {
    parties.settings.refreshTokens = true
    await requestPid(2 * DAYS)
    wait(DAYS)
    parties.expireAccessTokens()
    expect(await wallet.checkDeferred()).toMatchObject({ changed: false, deferred: [{}] })
    // The issuer can also end it early
    parties.expireAccessTokens()
    wait(60)
    expect(await wallet.checkDeferred()).toMatchObject({ changed: false, deferred: [{}] })

    wait(DAYS)
    parties.expireAccessTokens()
    expect(await wallet.checkDeferred()).toEqual({ changed: true, deferred: [] })
    const [credential] = await wallet.listCredentials()
    expect(credential).toMatchObject({ renewable: true })
    await wallet.renewCredential(credential?.id ?? '')
  })

  test('keeps what the issuer answers out of the log of the server, and out of the history', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { fetch } = parties.app
    let answer: Response
    const answerWith = (path: string, body: object, status = 200) => {
      answer = Response.json(body, { status })
      vi.spyOn(parties.app, 'fetch').mockImplementation(async (request, ...rest) =>
        request.url.endsWith(path) ? answer.clone() : fetch.call(parties.app, request, ...rest)
      )
    }
    await requestPid()
    for (const [body, status] of [
      [{ transaction_id: 'other', credentials: [{ credential: 'ERIKA' }] }, 200],
      [{ given_name: 'ERIKA' }, 500],
    ] as const) {
      wait(60 * 60)
      answerWith('/deferred', body, status)
      expect(await wallet.checkDeferred()).toMatchObject({ deferred: [{}] })
    }
    expect(warn.mock.calls.map((call) => call.length)).toEqual([1, 1])
    expect(warn.mock.calls.flat().join()).toMatch(/of parties\.example could not be checked: .*, status 500/)
    expect(JSON.stringify(warn.mock.calls)).not.toContain('ERIKA')

    answerWith('/credential', { given_name: 'ERIKA' }, 400)
    const offer = await wallet.receiveRequest(parties.createOffer())
    await expect(wallet.approve(offer.id)).rejects.toMatchObject({ code: 'issuer_error' })
    const [entry] = await wallet.listHistory()
    expect(entry).toMatchObject({ status: 'failed' })
    expect(JSON.stringify(entry)).not.toContain('ERIKA')
    vi.restoreAllMocks()
  })

  test('gives up when the access expired, or the issuer refuses', async () => {
    await requestPid()
    wait(6)
    parties.expireAccessTokens()
    expect(await wallet.checkDeferred()).toEqual({ changed: true, deferred: [] })
    expect((await wallet.listHistory())[0]).toMatchObject({
      status: 'failed',
      reason: expect.stringContaining('expired'),
    })

    await requestPid()
    parties.finishDeferred({ denied: true })
    wait(6)
    expect(await wallet.checkDeferred()).toEqual({ changed: true, deferred: [] })
    expect((await wallet.listHistory())[0]).toMatchObject({
      status: 'failed',
      reason: 'The issuer does not issue the credential: You are not entitled to it',
    })
    expect(stores.keyCount()).toBe(0)
  })

  test('tries again later when the issuer can not be reached', async () => {
    await requestPid(1)
    wait(6)
    online = false
    expect(await wallet.checkDeferred()).toMatchObject({ changed: false, deferred: [{}] })
    online = true
    expect(await wallet.checkDeferred()).toMatchObject({ changed: false, deferred: [{}] })
    wait(61)
    expect(await wallet.checkDeferred()).toEqual({ changed: true, deferred: [] })
    expect(await wallet.listCredentials()).toHaveLength(1)
  })

  test('refuses a credential that is not valid', async () => {
    parties.faults.bindToWrongKey = true
    await requestPid(1)
    wait(6)
    expect(await wallet.checkDeferred()).toEqual({ changed: true, deferred: [] })
    expect(await wallet.listCredentials()).toEqual([])
    expect(parties.notifications).toMatchObject([{ event: 'credential_failure' }])
    expect(stores.keyCount()).toBe(0)
  })

  test('can be cancelled', async () => {
    await requestPid()
    const { deferred } = await wallet.checkDeferred()
    await wallet.cancelDeferred(deferred[0]?.id ?? '')
    expect(await wallet.checkDeferred()).toEqual({ changed: false, deferred: [] })
    expect(await wallet.listHistory()).toMatchObject([{ status: 'cancelled' }])
    expect(stores.keyCount()).toBe(0)
  })

  /** Runs `action` when the issuer has issued a deferred credential, and the wallet didn't save it yet. */
  const beforeSaving = (action: () => Promise<void>) => {
    const { fetch } = parties.app
    parties.app.fetch = async (request, ...rest) => {
      const response = await fetch(request, ...rest)
      if (request.url.endsWith('/deferred')) await action()
      return response
    }
  }

  test('does not add a credential that is cancelled while it is checked', async () => {
    await requestPid(1)
    const { deferred } = await wallet.checkDeferred()
    beforeSaving(() => wallet.cancelDeferred(deferred[0]?.id ?? ''))
    wait(6)
    expect(await wallet.checkDeferred()).toEqual({ changed: false, deferred: [] })
    expect(await wallet.listCredentials()).toEqual([])
    expect(await wallet.listHistory()).toMatchObject([{ status: 'cancelled' }])
    expect(parties.notifications).toMatchObject([{ event: 'credential_deleted' }])
    expect(stores.keyCount()).toBe(0)
  })

  test('does not bring back a credential that is deleted while its deferred renewal is checked', async () => {
    parties.settings.refreshTokens = true
    await receivePid()
    const id = (await wallet.listCredentials())[0]?.id ?? ''
    parties.settings.deferSeconds = 1
    await wallet.renewCredential(id)
    beforeSaving(() => wallet.deleteCredential(id))
    wait(6)
    expect(await wallet.checkDeferred()).toEqual({ changed: false, deferred: [] })
    expect(await wallet.listCredentials()).toEqual([])
    expect(parties.notifications).toMatchObject([{ event: 'credential_accepted' }, { event: 'credential_deleted' }])
    expect(stores.keyCount()).toBe(0)
  })

  test('keeps a credential while its renewal is deferred', async () => {
    parties.settings.refreshTokens = true
    await receivePid()
    const [before] = await wallet.listCredentials()
    const id = before?.id ?? ''
    parties.settings.deferSeconds = 1
    expect(await wallet.renewCredential(id)).toEqual(before)
    await expect(wallet.renewCredential(id)).rejects.toThrow('still preparing')

    wait(6)
    expect(await wallet.checkDeferred()).toEqual({ changed: true, deferred: [] })
    expect(await wallet.listCredentials()).toMatchObject([{ id, createdAt: before?.createdAt, unusedCopies: 3 }])
    expect((await wallet.listCredentials())[0]?.renewedAt).toBeGreaterThan(0)
    expect(stores.keyCount()).toBe(4)

    // Without the credential there is nothing to renew
    await wallet.renewCredential(id)
    await wallet.deleteCredential(id)
    expect((await wallet.checkDeferred()).deferred).toEqual([])
    expect(stores.keyCount()).toBe(0)
  })
})

describe('attestations', () => {
  const setUp = async ({ trusted = true, withProvider = true } = {}) => {
    const identity = await createWalletProviderIdentity()
    const provider = new TestWalletProvider({
      loadIdentity: async () => identity,
      url: 'https://wallet.example/provider',
    })
    const root = await provider.rootCertificate()
    parties = await createTestParties({ baseUrl, trustedWalletProviders: async () => (trusted ? [root] : []) })
    wallet = new Wallet({
      ...stores,
      crypto: webCrypto,
      provider: withProvider ? provider : undefined,
      fetch: async (url, init) => parties.app.fetch(new Request(String(url), init as RequestInit)),
    })
  }

  test.each([true, false])('authenticates with a wallet attestation (challenge endpoint: %s)', async (endpoint) => {
    await setUp()
    parties.settings.requireWalletAttestation = true
    parties.settings.challengeEndpoint = endpoint
    const offer = await wallet.receiveRequest(parties.createOffer())
    expect(offer).toMatchObject({ attestations: { wallet: true, keys: false } })
    await wallet.approve(offer.id)

    expect(parties.attestations.wallet).toEqual([
      expect.objectContaining({
        sub: 'nefolio',
        wallet_name: 'Nefolio',
        wallet_version: expect.any(String),
        client_status: {
          status: { status_list: { idx: expect.any(Number), uri: 'https://wallet.example/provider/status-list' } },
          exp: expect.any(Number),
        },
      }),
    ])
    expect(parties.attestations.key).toEqual([])
    expect(stores.keyCount()).toBe(3)
  })

  test.each([
    { challengeEndpoint: true, dpopNonce: false },
    { challengeEndpoint: false, dpopNonce: false },
    { challengeEndpoint: false, dpopNonce: true },
  ])('authenticates with a wallet attestation and only the DPoP proof (%o)', async (settings) => {
    await setUp()
    Object.assign(parties.settings, settings, {
      requireWalletAttestation: true,
      walletAttestationMethod: 'attest_jwt_client_auth_dpop',
      refreshTokens: true,
    })
    const offer = await wallet.receiveRequest(parties.createOffer())
    expect(offer).toMatchObject({ attestations: { wallet: true } })
    await wallet.approve(offer.id)
    expect(parties.attestations.wallet).toMatchObject([{ sub: 'nefolio' }])

    const [credential] = await wallet.listCredentials()
    await wallet.renewCredential(credential?.id ?? '')
    const [received, renewed] = parties.attestations.wallet
    expect(parties.attestations.wallet).toHaveLength(2)
    expect(renewed?.cnf).toEqual(received?.cnf)
  })

  test('uses another key and status entry with each issuance', async () => {
    await setUp()
    await receivePid()
    await receivePid()
    const [first, second] = parties.attestations.wallet
    expect(first?.cnf).not.toEqual(second?.cnf)
    expect(first?.client_status).not.toEqual(second?.client_status)
  })

  test.each(['pid-attested', 'pid-attestation-proof'] as const)('attests a batch of keys for %s', async (id) => {
    await setUp()
    const offer = await wallet.receiveRequest(parties.createOffer({ configurationId: id }))
    expect(offer).toMatchObject({ attestations: { wallet: true, keys: true } })
    await wallet.approve(offer.id)

    expect(await wallet.listCredentials()).toMatchObject([{ unusedCopies: 3 }])
    expect(parties.attestations.key).toMatchObject([
      { key_storage: ['iso_18045_high'], user_authentication: ['iso_18045_high'], key_storage_status: { status: {} } },
    ])
    expect(parties.attestations.key[0]?.attested_keys).toHaveLength(3)

    // Each copy is stored with its own key, although the issuer returns them in another order
    for (let index = 0; index < 3; index++) {
      const { id: session, url } = parties.createPresentationRequest({
        dcqlQuery: id === 'pid-attested' ? DEFAULT_DCQL_QUERY : MDOC_DCQL_QUERY,
      })
      await wallet.approve((await wallet.receiveRequest(url)).id)
      expect(parties.outcome(session)).toMatchObject({ status: 'verified' })
    }
  })

  test('is rejected by an issuer that does not trust the provider', async () => {
    await setUp({ trusted: false })
    await expect(receivePid()).rejects.toMatchObject({
      code: 'issuer_error',
      message: expect.stringContaining('invalid_client_attestation'),
    })
    expect(stores.keyCount()).toBe(0)
  })

  test('needs a provider for a key attestation', async () => {
    await setUp({ withProvider: false })
    await expect(receivePid('pid-attested')).rejects.toMatchObject({ code: 'unsupported' })
    await receivePid()
    expect(parties.attestations.wallet).toEqual([])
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
    expect(parties.outcome(id)).toEqual({
      status: 'pending',
    })

    expect(await wallet.approve(request.id)).toEqual({
      type: 'presentation',
      redirectUri: `${baseUrl}/verifier/result/${id}`,
    })
    expect(parties.outcome(id)).toEqual({
      status: 'verified',
      presentations: [expect.objectContaining({ id: 'pid', claims: disclosed })],
      claims: disclosed,
      encrypted: mode === 'direct_post.jwt',
      holderKey: expect.any(String),
      keyBinding: expect.anything(),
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
})

describe.each([
  ['pid', DEFAULT_DCQL_QUERY],
  ['pid-mdoc', MDOC_DCQL_QUERY],
] as const)('several credentials for one query (%s)', (configurationId, single) => {
  const queryId = single.credentials[0]?.id ?? ''
  const several = withMultiple(single)
  const receive = async (options: Parameters<typeof parties.createPresentationRequest>[0] = {}) => {
    const { id, url } = parties.createPresentationRequest({ dcqlQuery: several, ...options })
    const request = await wallet.receiveRequest(url)
    if (request.type !== 'presentation') throw new Error('Not a presentation request')
    return { id, request, credentialIds: request.queries[0]?.options.map((option) => option.credentialId) ?? [] }
  }
  const copies = async () => (await wallet.listCredentials()).map(({ unusedCopies }) => unusedCopies)

  beforeEach(async () => {
    for (let index = 0; index < 3; index++) await receivePid(configurationId)
  })

  test.each(['direct_post', 'direct_post.jwt'] as const)('presents those that were selected (%s)', async (mode) => {
    const { id, request, credentialIds } = await receive({ responseMode: mode })
    expect(request.queries).toMatchObject([{ queryId, multiple: true, options: [{}, {}, {}] }])
    const shared = credentialIds.slice(1)
    await wallet.approve(request.id, { selection: { [queryId]: shared } })

    const outcome = parties.outcome(id)
    if (outcome.status !== 'verified') throw new Error('Not verified')
    expect(outcome.presentations).toMatchObject([
      { id: queryId, claims: { given_name: 'Erika' } },
      { id: queryId, claims: { given_name: 'Erika' } },
    ])
    // Each is signed with a key of its own credential
    expect(new Set(outcome.presentations.map(({ holderKey }) => holderKey)).size).toBe(2)
    const unused = (await wallet.listCredentials()).map((credential) => [credential.id, credential.unusedCopies])
    expect(Object.fromEntries(unused)).toEqual({
      [credentialIds[0] ?? '']: 3,
      [shared[0] ?? '']: 2,
      [shared[1] ?? '']: 2,
    })

    const entry = (await wallet.listHistory()).find(({ type }) => type === 'presentation')
    expect(entry?.credentials.map(({ credentialId }) => credentialId)).toEqual(shared)
    expect(entry?.credentials.every(({ claims }) => claims.length > 0)).toBe(true)
  })

  test('works over the Digital Credentials API', async () => {
    const { id, request } = await parties.createDcApiRequest({ dcqlQuery: several, signed: true })
    const view = await wallet.receiveDcApiRequest({ ...request, origin: 'https://parties.example' })
    const ids = view.type === 'presentation' && view.queries[0]?.options.map((option) => option.credentialId)
    const result = await wallet.approve(view.id, { selection: { [queryId]: ids || [] } })
    if (result.type !== 'presentation' || !result.response) throw new Error('No response')
    expect(await parties.completeDcApi(id, result.response.data)).toMatchObject({
      status: 'verified',
      presentations: [{}, {}, {}],
    })
  })

  test('presents one when nothing was selected, or one id as text or in a list', async () => {
    for (const select of [() => undefined, (id = '') => id, (id = '') => [id]]) {
      const { id, request, credentialIds } = await receive()
      const selected = select(credentialIds[2])
      await wallet.approve(request.id, { selection: selected ? { [queryId]: selected } : undefined })
      expect(parties.outcome(id)).toMatchObject({ status: 'verified', presentations: [{ id: queryId }] })
      const [entry] = (await wallet.listHistory()).filter((entry) => entry.id === request.id)
      expect(entry?.credentials).toMatchObject([{ credentialId: selected ? credentialIds[2] : credentialIds[0] }])
    }
  })

  test('refuses a selection that is not valid, and sends nothing', async () => {
    const { id, request, credentialIds } = await receive()
    const [first = '', second = ''] = credentialIds
    for (const [selection, code] of [
      [{ [queryId]: [] }, 'no_matching_credential'],
      [{ [queryId]: [first, 'unknown'] }, 'no_matching_credential'],
      [{ [queryId]: [first, first] }, 'invalid_request'],
      [{ [queryId]: first, other: second }, 'invalid_request'],
    ] as const) {
      const options = { selection: selection as Record<string, string | string[]> }
      await expect(wallet.approve(request.id, options)).rejects.toMatchObject({ code })
    }
    const one = await receive({ dcqlQuery: single })
    expect(one.request.queries).toMatchObject([{ multiple: false }])
    await expect(wallet.approve(one.request.id, { selection: { [queryId]: [first, second] } })).rejects.toMatchObject({
      code: 'invalid_request',
    })

    expect([parties.outcome(id), parties.outcome(one.id)]).toEqual([{ status: 'pending' }, { status: 'pending' }])
    expect(await copies()).toEqual([3, 3, 3])
  })

  test('sends nothing when one of them fails', async () => {
    const { id, request, credentialIds } = await receive()
    const options = { selection: { [queryId]: credentialIds } }
    const { sign } = stores.keys
    let signatures = 0
    stores.keys.sign = async (...args) => {
      if (++signatures === 2) throw new Error('No key')
      return sign(...args)
    }
    await expect(wallet.approve(request.id, options)).rejects.toThrow('No key')
    expect(signatures).toBe(2)
    expect(parties.outcome(id)).toEqual({ status: 'pending' })
    expect((await wallet.listHistory()).filter(({ type }) => type === 'presentation')).toEqual([])

    // It can be tried again
    await wallet.approve(request.id, options)
    expect(parties.outcome(id)).toMatchObject({ status: 'verified', presentations: [{}, {}, {}] })
  })

  test('uses up no copy when one of them was deleted', async () => {
    const { id, request, credentialIds } = await receive()
    await wallet.deleteCredential(credentialIds[2] ?? '')
    await expect(wallet.approve(request.id, { selection: { [queryId]: credentialIds } })).rejects.toMatchObject({
      code: 'no_matching_credential',
    })
    expect(parties.outcome(id)).toEqual({ status: 'pending' })
    expect(await copies()).toEqual([3, 3])
  })
})

describe('transaction data', () => {
  const pid = DEFAULT_DCQL_QUERY.credentials[0]
  const payload = (changes: object) => ({ ...PAYMENT, payload: { ...PAYMENT.payload, ...changes } })
  const receive = (transactionData: object[], dcqlQuery?: unknown) => {
    const { id, url } = parties.createPresentationRequest({ transactionData, dcqlQuery, signed: true })
    return wallet.receiveRequest(url).then((request) => {
      if (request.type !== 'presentation') throw new Error('Not a presentation request')
      return { id, request }
    })
  }

  test('confirms a payment', async () => {
    await receivePid()
    const { id, request } = await receive([PAYMENT])
    const { type, payload } = PAYMENT
    expect(request.transactions).toEqual([{ type, payload }])
    await wallet.approve(request.id)
    const outcome = parties.outcome(id)
    expect(outcome).toMatchObject({ status: 'verified', keyBinding: { response_mode: 'direct_post.jwt' } })
    expect(await wallet.listHistory()).toMatchObject([{ status: 'completed', transactions: [{ payload }] }, {}])
  })

  test('confirms over the Digital Credentials API', async () => {
    await receivePid()
    const { id, request } = await parties.createDcApiRequest({ transactionData: [PAYMENT], signed: true })
    const { id: requestId } = await wallet.receiveDcApiRequest({ ...request, origin: 'https://parties.example' })
    const result = await wallet.approve(requestId)
    if (result.type !== 'presentation' || !result.response) throw new Error('No response')
    expect(await parties.completeDcApi(id, result.response.data)).toMatchObject({ status: 'verified' })
  })

  test('adds nothing to a presentation without a transaction', async () => {
    await receivePid()
    const { id, url } = parties.createPresentationRequest()
    await wallet.approve((await wallet.receiveRequest(url)).id)
    const outcome = parties.outcome(id)
    expect(outcome.status === 'verified' && Object.keys(outcome.keyBinding ?? {}).sort()).toEqual(
      ['aud', 'iat', 'nonce', 'sd_hash'].sort()
    )
  })

  test('confirms each transaction once, with one of the credentials', async () => {
    await receivePid()
    const dcqlQuery = { credentials: [pid, { ...pid, id: 'other' }] }
    const { id, request } = await receive(
      [PAYMENT, PAYMENT, { ...PAYMENT, credential_ids: ['other', 'pid'] }],
      dcqlQuery
    )
    await wallet.approve(request.id)
    expect(parties.outcome(id)).toMatchObject({ status: 'verified' })
  })

  test('is confirmed with one credential, also when the verifier accepts several', async () => {
    await receivePid()
    await receivePid()
    const { credentials } = withMultiple(DEFAULT_DCQL_QUERY)
    const dcqlQuery = { credentials: [...credentials, { ...credentials[0], id: 'other' }] }
    const { id, request } = await receive([PAYMENT], dcqlQuery)
    // A query that has nothing to do with the transaction can still be answered with several
    expect(request.queries).toMatchObject([
      { queryId: 'pid', multiple: false },
      { queryId: 'other', multiple: true },
    ])
    const both = request.queries[0]?.options.map(({ credentialId }) => credentialId) ?? []
    await expect(wallet.approve(request.id, { selection: { pid: both } })).rejects.toMatchObject({
      code: 'invalid_request',
    })
    await wallet.approve(request.id, { selection: { pid: both.slice(1), other: both } })
    const outcome = parties.outcome(id)
    if (outcome.status !== 'verified') throw new Error('Not verified')
    expect(
      outcome.presentations.map(({ id, keyBinding }) => [id, keyBinding?.transaction_data_hashes !== undefined])
    ).toEqual([
      ['pid', true],
      ['other', false],
      ['other', false],
    ])
  })

  test('only offers alternatives that can confirm it', async () => {
    await receivePid()
    const dcqlQuery = {
      credentials: [{ ...pid, id: 'other' }, pid],
      credential_sets: [{ options: [['other'], ['pid']] }],
    }
    const { id, request } = await receive([PAYMENT], dcqlQuery)
    expect(request.choices).toEqual([[['pid']]])
    await wallet.approve(request.id)
    expect(parties.outcome(id)).toMatchObject({ status: 'verified' })
  })

  test.each([
    ['unknown type', { ...PAYMENT, type: 'payment' }, 'unsupported'],
    ['unknown parameter', payload({ tip: 5 }), 'invalid_request'],
    ['unknown parameter outside of the payload', { ...PAYMENT, note: 'x' }, 'invalid_request'],
    ['missing parameter', payload({ payee: undefined }), 'invalid_request'],
    ['wrong value', payload({ currency: 'euro' }), 'invalid_request'],
    ['amount as text', payload({ amount: '49.99' }), 'invalid_request'],
    ['two dates', payload({ execution_date: '2027-01-01', recurrence: { frequency: 'MNTH' } }), 'invalid_request'],
    ['credential that is not asked for', { ...PAYMENT, credential_ids: ['pid', 'x'] }, 'invalid_request'],
    ['other hash algorithm', { ...PAYMENT, transaction_data_hashes_alg: ['sha-512'] }, 'unsupported'],
    ['valid one next to it', [PAYMENT, { ...PAYMENT, type: 'x' }], 'unsupported'],
  ])('refuses a transaction with an %s', async (_, entries, code) => {
    await receivePid()
    await expect(receive([entries].flat())).rejects.toMatchObject({ code })
  })

  test('refuses to confirm with an mdoc', async () => {
    await receivePid('pid-mdoc')
    const credential_ids = MDOC_DCQL_QUERY.credentials.map(({ id }) => id)
    await expect(receive([{ ...PAYMENT, credential_ids }], MDOC_DCQL_QUERY)).rejects.toMatchObject({
      code: 'unsupported',
    })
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
      presentations: [expect.objectContaining({ id: 'pid-mdoc', claims: disclosed })],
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

describe('issuance over the Digital Credentials API', () => {
  const response = { protocol: 'openid4vci-v1', data: {} }
  const origin = 'https://shop.example'

  test('receives the offer of a website, and tells it when it is done', async () => {
    const view = await wallet.receiveDcApiRequest({ ...parties.createDcApiOffer(), origin })
    expect(view).toMatchObject({
      type: 'offer',
      website: origin,
      issuer: { identifier: `${baseUrl}/issuer` },
      credentials: [{ configurationId: 'pid' }],
    })
    expect(await wallet.listCredentials()).toEqual([])
    expect(await wallet.approve(view.id)).toMatchObject({
      type: 'offer',
      credentials: [{ name: 'Test PID' }],
      response,
    })
  })

  test('has no response for an offer from a link', async () => {
    expect(await receivePid()).not.toHaveProperty('response')
  })

  test('takes the metadata from the issuer, not from the website', async () => {
    const { protocol, data } = parties.createDcApiOffer()
    const credential_issuer_metadata = { credential_issuer: data.credential_issuer, display: [{ name: 'Your bank' }] }
    const input = { protocol, data: { ...data, credential_issuer_metadata }, origin }
    expect(await wallet.receiveDcApiRequest(input)).toMatchObject({ issuer: { name: 'Test PID Issuer' } })
  })

  test('keeps a percent sign in the offer', async () => {
    const { protocol, data } = parties.createDcApiOffer({ txCode: '1234' })
    const [[name, grant]] = Object.entries(data.grants ?? {}) as [[string, object]]
    const tx_code = { description: '100% secret, not %41' }
    const input = { protocol, data: { ...data, grants: { [name]: { ...grant, tx_code } } }, origin }
    expect(await wallet.receiveDcApiRequest(input)).toMatchObject({ txCode: tx_code })
  })

  test('rejects what is not an offer, and an origin that is not a website', async () => {
    const offer = parties.createDcApiOffer()
    const send = (change: object) => wallet.receiveDcApiRequest({ ...offer, origin, ...change })
    await expect(send({ data: {} })).rejects.toMatchObject({ code: 'invalid_request' })
    await expect(send({ origin: 'null' })).rejects.toMatchObject({ code: 'invalid_request' })
  })
})

describe('Digital Credentials API', () => {
  beforeEach(async () => {
    await receivePid()
    await receivePid('pid-mdoc')
  })

  const receive = async (options: Parameters<typeof parties.createDcApiRequest>[0], origin = baseUrl) => {
    const { id, request } = await parties.createDcApiRequest(options)
    return { id, view: await wallet.receiveDcApiRequest({ ...request, origin }) }
  }

  test.each([
    { signed: true, responseMode: 'dc_api.jwt', mdoc: false },
    { signed: true, responseMode: 'dc_api.jwt', mdoc: true },
    { signed: false, responseMode: 'dc_api.jwt', mdoc: false },
    { signed: false, responseMode: 'dc_api', mdoc: false },
    { signed: false, responseMode: 'dc_api', mdoc: true },
  ] as const)('returns the response to the client (%o)', async ({ mdoc, ...options }) => {
    const { id, view } = await receive({ ...options, dcqlQuery: mdoc ? MDOC_DCQL_QUERY : undefined })
    expect(view).toMatchObject({ type: 'presentation', website: baseUrl, verifier: { signed: options.signed } })

    const result = await wallet.approve(view.id)
    if (result.type !== 'presentation' || !result.response) throw new Error('No response')
    expect(result.response.protocol).toBe(options.signed ? 'openid4vp-v1-signed' : 'openid4vp-v1-unsigned')
    expect(parties.outcome(id)).toEqual({ status: 'pending' })
    expect(await parties.completeDcApi(id, result.response.data)).toMatchObject({
      status: 'verified',
      encrypted: options.responseMode === 'dc_api.jwt',
      claims: mdoc ? expect.anything() : { given_name: 'Erika', birthdate: '1984-08-12' },
    })
    expect(await wallet.listHistory()).toMatchObject([{ type: 'presentation', status: 'completed' }, {}, {}])
  })

  test('refuses a signed request that another website passes on', async () => {
    await expect(receive({ signed: true }, 'https://evil.example')).rejects.toMatchObject({ code: 'invalid_request' })
  })

  test('binds the presentation to the website that asked', async () => {
    const { id, view } = await receive({ signed: false }, 'https://evil.example')
    expect(view).toMatchObject({
      website: 'https://evil.example',
      verifier: { identifier: 'origin:https://evil.example' },
    })
    const result = await wallet.approve(view.id)
    if (result.type !== 'presentation' || !result.response) throw new Error('No response')
    expect(await parties.completeDcApi(id, result.response.data)).toMatchObject({ status: 'invalid' })
  })

  test('rejects a wrong signature, origin, protocol or response mode', async () => {
    const { request } = await parties.createDcApiRequest({ signed: true })
    const send = (change: object) => wallet.receiveDcApiRequest({ ...request, origin: baseUrl, ...change })
    for (const origin of ['null', '', `${baseUrl}/`, 'http://parties.example', 'chrome-extension://abc']) {
      await expect(send({ origin })).rejects.toMatchObject({ code: 'invalid_request' })
    }
    await expect(send({ protocol: 'openid4vp-v2' })).rejects.toMatchObject({ code: 'unsupported' })
    await expect(send({ protocol: 'openid4vp-v1-unsigned' })).rejects.toMatchObject({ code: 'invalid_request' })
    const { request: direct } = await parties.createDcApiRequest({ extraParams: { response_mode: 'direct_post' } })
    await expect(send(direct)).rejects.toMatchObject({ code: 'invalid_request' })
    parties.faults.invalidRequestSignature = true
    await expect(receive({ signed: true })).rejects.toMatchObject({ code: 'invalid_request' })
  })

  test('sends nothing when the user declines', async () => {
    const { id, view } = await receive({ signed: true })
    await wallet.decline(view.id)
    expect(parties.outcome(id)).toEqual({ status: 'pending' })
    expect(await wallet.listHistory()).toMatchObject([{ status: 'declined' }, {}, {}])
  })
})
