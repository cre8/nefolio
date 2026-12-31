import {
  createTestParties,
  DEFAULT_DCQL_QUERY,
  MDOC_DCQL_QUERY,
  PAYMENT,
  type PresentationOutcome,
  withoutHolderBinding,
} from '@wallet/test-parties'
import { decodeJwt, decodeProtectedHeader } from 'jose'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { WalletError } from './error.ts'
import { createMemoryStores } from './memory.ts'
import {
  ISSUANCE_MISTAKES,
  type IssuanceMistake,
  type Mistake,
  PRESENTATION_MISTAKES,
  type PresentationMistake,
} from './mistakes.ts'
import type { LogPart } from './protocol-log.ts'
import { createWalletProviderIdentity, TestWalletProvider } from './provider.ts'
import { createSigner } from './signer.ts'
import type { OfferView, PendingRequest, PresentationRequest, PresentationView } from './types.ts'
import { Wallet } from './wallet.ts'
import { webCrypto } from './webcrypto.ts'
import { changeClaim } from './wrong-presentation.ts'

const PROVIDER_URL = 'https://wallet.example/api/wallet-provider'

let parties: Awaited<ReturnType<typeof createTestParties>>
let stores: ReturnType<typeof createMemoryStores>
let provider: TestWalletProvider
let wallet: Wallet
let log: Map<string, LogPart[]>
/** The body of each response to a verifier. */
let submitted: URLSearchParams[]

const createWallet = (allowMistakes: boolean) =>
  new Wallet({
    ...stores,
    crypto: webCrypto,
    provider,
    redirectUri: 'https://wallet.example/callback',
    allowMistakes,
    log: {
      add: async (id, part) => void log.set(id, [...(log.get(id) ?? []), part]),
      copy: async (from, to) => void log.set(to, [...(log.get(to) ?? []), ...(log.get(from) ?? [])]),
      delete: async (id) => void log.delete(id),
    },
    fetch: async (url, init) => {
      if (String(url).includes('/verifier/response/')) submitted.push(new URLSearchParams(String(init?.body)))
      return parties.app.fetch(new Request(String(url), init as RequestInit))
    },
  })

const createParties = (checkStatus = true) =>
  createTestParties({
    baseUrl: 'https://parties.example',
    trustedWalletProviders: async () => [await provider.rootCertificate()],
    loadStatusList: checkStatus ? () => provider.statusListJwt() : undefined,
  })

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const identity = await createWalletProviderIdentity()
  provider = new TestWalletProvider({ url: PROVIDER_URL, loadIdentity: async () => identity })
  parties = await createParties()
  stores = createMemoryStores({ allowMistakes: true })
  log = new Map()
  submitted = []
  wallet = createWallet(true)
})

const receive = async (options: Parameters<typeof parties.createOffer>[0] = {}) =>
  wallet.approve((await wallet.receiveRequest(parties.createOffer(options))).id)
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error('It was accepted')
    },
    (error: WalletError) => error
  )
const mistakesOf = (view: unknown) => [
  ...new Set((view as PresentationView).queries.flatMap(({ options }) => options.flatMap((o) => o.mistakes ?? []))),
]
const errorOf = (outcome: PresentationOutcome) => ('error' in outcome ? outcome.error : outcome.status)

/** What the test verifier says about each. */
const KEY_BINDING_ERRORS: Partial<Record<PresentationMistake, RegExp>> = {
  wrong_nonce: /Wrong nonce/,
  wrong_audience: /"aud"/,
  old_key_binding: /"iat".*past/,
  expired_key_binding: /"exp"/,
  future_key_binding: /"iat".*should be in the past/,
  wrong_key: /signature verification failed/,
  no_key_binding: /Invalid Compact JWS/,
  changed_claim: /Unknown disclosure/,
}
const MDOC_ERRORS: Partial<Record<PresentationMistake, RegExp>> = {
  wrong_session_transcript: /Wrong device signature/,
  wrong_key: /Wrong device signature/,
  changed_claim: /Wrong digest/,
}
const each = (errors: Partial<Record<PresentationMistake, RegExp>>) =>
  Object.entries(errors) as [PresentationMistake, RegExp][]

describe('a verifier refuses', () => {
  describe.each(['direct_post', 'direct_post.jwt'] as const)('with %s', (responseMode) => {
    test.each(each(KEY_BINDING_ERRORS))('an SD-JWT VC with %s', async (mistake, error) => {
      await receive()
      const { id, url } = parties.createPresentationRequest({ responseMode })
      const view = await wallet.receiveRequest(url)
      expect(mistakesOf(view)).toContain(mistake)
      const refused = await failure(wallet.approve(view.id, { mistake }))
      expect(refused).toMatchObject({ code: 'verifier_error', mistake: { type: mistake, outcome: 'refused' } })
      expect(errorOf(parties.outcome(id))).toMatch(error)
    })

    test.each(each(MDOC_ERRORS))('an mdoc with %s', async (mistake, error) => {
      await receive({ configurationId: 'pid-mdoc' })
      const { id, url } = parties.createPresentationRequest({ responseMode, dcqlQuery: MDOC_DCQL_QUERY })
      const view = await wallet.receiveRequest(url)
      expect(mistakesOf(view).sort()).toEqual(Object.keys(MDOC_ERRORS).sort())
      await expect(wallet.approve(view.id, { mistake })).rejects.toMatchObject({ mistake: { outcome: 'refused' } })
      expect(errorOf(parties.outcome(id))).toMatch(error)
    })

    test('a confirmation of another transaction', async () => {
      await receive()
      const { id, url } = parties.createPresentationRequest({ responseMode, transactionData: [PAYMENT] })
      const view = await wallet.receiveRequest(url)
      expect(mistakesOf(view)).toContain('wrong_transaction_data')
      const approval = wallet.approve(view.id, { mistake: 'wrong_transaction_data' })
      await expect(approval).rejects.toMatchObject({ mistake: { outcome: 'refused' } })
      expect(errorOf(parties.outcome(id))).toBe('The transaction is not confirmed')
    })

    test('a changed claim of a credential without a key', async () => {
      await receive({ configurationId: 'pid-unbound' })
      const dcqlQuery = withoutHolderBinding(DEFAULT_DCQL_QUERY)
      const { id, url } = parties.createPresentationRequest({ responseMode, dcqlQuery })
      const view = await wallet.receiveRequest(url)
      expect(mistakesOf(view)).toEqual(['changed_claim'])
      const approval = wallet.approve(view.id, { mistake: 'changed_claim' })
      await expect(approval).rejects.toMatchObject({ mistake: { outcome: 'refused' } })
      expect(errorOf(parties.outcome(id))).toBe('Unknown disclosure')
    })
  })

  describe.each(['dc_api', 'dc_api.jwt'] as const)('with %s', (responseMode) => {
    test.each(each(KEY_BINDING_ERRORS))('an SD-JWT VC with %s', async (mistake, error) => {
      await receive()
      const { id, request } = await parties.createDcApiRequest({ responseMode })
      const view = await wallet.receiveDcApiRequest({ ...request, origin: 'https://parties.example' })
      const result = await wallet.approve(view.id, { mistake })
      // Only the website knows what it makes of it
      expect(result).toMatchObject({ type: 'presentation', mistake: { type: mistake, outcome: 'unknown' } })
      const { response } = result as { response: { data: Record<string, unknown> } }
      expect(errorOf(await parties.completeDcApi(id, response.data))).toMatch(error)
    })
  })

  test.each(each(MDOC_ERRORS))('an mdoc over org-iso-mdoc with %s', async (mistake, error) => {
    await receive({ configurationId: 'pid-mdoc' })
    const { id, request } = await parties.createIsoMdocDcApiRequest()
    const view = await wallet.receiveDcApiRequest({ ...request, origin: 'https://parties.example' })
    expect(mistakesOf(view)).toContain(mistake)
    const result = await wallet.approve(view.id, { mistake })
    const { response } = result as { response: { data: Record<string, unknown> } }
    expect(errorOf(await parties.completeDcApi(id, response.data))).toMatch(error)
  })
})

test('every mistake in a presentation is tested above', () => {
  const tested = [...Object.keys(KEY_BINDING_ERRORS), ...Object.keys(MDOC_ERRORS), 'wrong_transaction_data']
  expect([...new Set(tested)].sort()).toEqual([...PRESENTATION_MISTAKES].sort())
})

describe('a presentation with a mistake', () => {
  const partsOf = (index = 0) => {
    const [presentation = ''] = JSON.parse(submitted[index]?.get('vp_token') ?? '{}').pid ?? []
    const keyBinding = presentation.split('~').at(-1)
    return { presentation, keyBinding: keyBinding ? decodeJwt(keyBinding) : undefined }
  }

  test('is of no use for anyone else', async () => {
    await receive()
    const { url } = parties.createPresentationRequest({ responseMode: 'direct_post' })
    const view = await wallet.receiveRequest(url)
    for (const mistake of ['wrong_nonce', 'wrong_audience'] as const)
      await failure(wallet.approve(view.id, { mistake }))
    const { nonce, client_id: clientId } = Object.fromEntries(new URL(url).searchParams)
    expect(partsOf(0).keyBinding).toMatchObject({ aud: clientId, nonce: expect.stringMatching(/^[\w-]{43}$/) })
    expect(partsOf(0).keyBinding?.nonce).not.toBe(nonce)
    expect(partsOf(1).keyBinding).toMatchObject({ aud: expect.stringMatching(/^redirect_uri:https:\/\/\w+\.invalid$/) })
  })

  test('never discloses more than what was shown', async () => {
    await receive()
    const { url } = parties.createPresentationRequest({ responseMode: 'direct_post' })
    const view = await wallet.receiveRequest(url)
    for (const mistake of mistakesOf(view)) await failure(wallet.approve(view.id, { mistake }))
    expect(submitted).toHaveLength(8)
    for (let index = 0; index < submitted.length; index++) {
      const names = partsOf(index)
        .presentation.split('~')
        .slice(1, -1)
        .map((disclosure: string) => JSON.parse(Buffer.from(disclosure, 'base64url').toString())[1])
      expect(names.sort()).toEqual(['birthdate', 'given_name'])
    }
  })

  test('uses one copy like any other, and the request can be approved again without it', async () => {
    await receive()
    const { id, url } = parties.createPresentationRequest()
    const view = await wallet.receiveRequest(url)
    await failure(wallet.approve(view.id, { mistake: 'wrong_nonce' }))
    expect((await wallet.listCredentials())[0]?.unusedCopies).toBe(2)

    // The verifier only takes one response for a request, so this is for one that has another
    const other = await wallet.receiveRequest(parties.createPresentationRequest().url)
    const result = await wallet.approve(other.id)
    expect(result).not.toHaveProperty('mistake')
    expect(errorOf(parties.outcome(id))).toBe('Wrong nonce')
    const history = (await wallet.listHistory()).filter(({ type }) => type === 'presentation')
    expect(history.map(({ status, mistake }) => [status, mistake?.type]).sort()).toEqual([
      ['completed', undefined],
      ['failed', 'wrong_nonce'],
    ])
  })

  test('is a finding when the verifier accepts it', async () => {
    await receive()
    const view = await wallet.receiveRequest(parties.createPresentationRequest({ careless: true }).url)
    const result = await wallet.approve(view.id, { mistake: 'wrong_nonce' })
    const mistake = { type: 'wrong_nonce', outcome: 'accepted' }
    expect(result).toEqual({ type: 'presentation', redirectUri: undefined, mistake })
    expect(await wallet.listHistory()).toContainEqual(expect.objectContaining({ id: view.id, mistake }))
    expect(log.get(view.id)?.at(-1)).toMatchObject({ action: 'approve', mistake })
  })

  test('stays in the history when the request is tried again', async () => {
    await receive()
    const view = await wallet.receiveRequest(parties.createPresentationRequest().url)
    await failure(wallet.approve(view.id, { mistake: 'wrong_nonce' }))
    await failure(wallet.approve(view.id))
    const entries = (await wallet.listHistory()).filter(({ type }) => type === 'presentation')
    expect(entries).toHaveLength(2)
    const kept = entries.find(({ mistake }) => mistake)
    expect(kept).toMatchObject({ status: 'failed', mistake: { type: 'wrong_nonce', outcome: 'refused' } })
    expect(log.get(kept?.id ?? '')?.at(-1)?.mistake).toEqual(kept?.mistake)
  })

  test('is all that is in the history when the request is then declined, as the response was sent', async () => {
    await receive()
    const view = await wallet.receiveRequest(parties.createPresentationRequest().url)
    await failure(wallet.approve(view.id, { mistake: 'wrong_nonce' }))
    // The verifier only takes one answer, so it refuses this one
    await wallet.decline(view.id)
    const [entry, ...others] = (await wallet.listHistory()).filter(({ type }) => type === 'presentation')
    expect(entry).toMatchObject({ id: view.id, status: 'failed', mistake: { outcome: 'refused' } })
    expect(others).toEqual([])
  })

  test('stays in the history when the offer is then declined', async () => {
    await receive()
    const view = await wallet.receiveRequest(parties.createOffer())
    await failure(wallet.approve(view.id, { mistake: 'expired_proof' }))
    // One entry, with its log
    const [entry] = await wallet.listHistory()
    expect(entry).toMatchObject({ id: view.id, mistake: { outcome: 'refused' } })
    expect(log.get(view.id)).toHaveLength(2)
    await wallet.decline(view.id)
    const statuses = (await wallet.listHistory()).map(({ status, mistake }) => [status, mistake?.outcome])
    expect(statuses.sort()).toEqual([
      ['completed', undefined],
      ['declined', undefined],
      ['failed', 'refused'],
    ])
  })

  test('says nothing about a verifier that fails itself', async () => {
    await receive()
    const view = await wallet.receiveRequest(parties.createPresentationRequest().url)
    vi.spyOn(parties.app, 'fetch').mockImplementation(async () => new Response('Oh no', { status: 500 }))
    const error = await failure(wallet.approve(view.id, { mistake: 'wrong_nonce' }))
    expect(error.mistake).toEqual({ type: 'wrong_nonce', outcome: 'unknown' })
  })

  test.each([
    [Response.json({ error: 'invalid_request' }), 'refused'],
    [new Response('Too many', { status: 429 }), 'unknown'],
    [new Response('Not here', { status: 404 }), 'unknown'],
  ])('is judged by what the verifier answers (%#)', async (answer, outcome) => {
    await receive()
    const view = await wallet.receiveRequest(parties.createPresentationRequest().url)
    vi.spyOn(parties.app, 'fetch').mockImplementation(async () => answer)
    expect((await failure(wallet.approve(view.id, { mistake: 'wrong_nonce' }))).mistake?.outcome).toBe(outcome)
  })

  test('is not called refused when the verifier already had an answer', async () => {
    await receive()
    const view = await wallet.receiveRequest(parties.createPresentationRequest().url)
    expect((await failure(wallet.approve(view.id, { mistake: 'wrong_nonce' }))).mistake?.outcome).toBe('refused')
    expect((await failure(wallet.approve(view.id, { mistake: 'wrong_key' }))).mistake?.outcome).toBe('unknown')
  })

  test('is in the history once, also when trying again fails before something is sent', async () => {
    await receive()
    const view = await wallet.receiveRequest(parties.createPresentationRequest().url)
    await failure(wallet.approve(view.id, { mistake: 'wrong_nonce' }))
    for (let count = 0; count < 2; count++) await failure(wallet.approve(view.id, { selection: { pid: 'other' } }))
    expect((await wallet.listHistory()).filter(({ mistake }) => mistake)).toHaveLength(1)
  })

  test('is not one of the key when the verifier needs no proof of it, also with an mdoc', async () => {
    await receive({ configurationId: 'pid-mdoc' })
    const dcqlQuery = withoutHolderBinding(MDOC_DCQL_QUERY)
    const view = await wallet.receiveRequest(parties.createPresentationRequest({ dcqlQuery }).url)
    expect(mistakesOf(view)).toEqual(['changed_claim'])
  })

  test('has to be possible for the request', async () => {
    await receive()
    const noKeyNeeded = parties.createPresentationRequest({ dcqlQuery: withoutHolderBinding(DEFAULT_DCQL_QUERY) })
    const view = await wallet.receiveRequest(noKeyNeeded.url)
    expect(mistakesOf(view)).toEqual(['changed_claim'])
    const mistakes: Mistake[] = ['wrong_nonce', 'wrong_transaction_data', 'wrong_session_transcript', 'expired_proof']
    for (const mistake of mistakes) {
      await expect(wallet.approve(view.id, { mistake })).rejects.toMatchObject({ code: 'invalid_request' })
    }
    expect(submitted).toHaveLength(0)
    expect((await wallet.listCredentials())[0]?.unusedCopies).toBe(3)
  })

  test('is refused where it is not allowed', async () => {
    await receive()
    const strict = createWallet(false)
    const view = await strict.receiveRequest(parties.createPresentationRequest().url)
    expect(JSON.stringify(view)).not.toContain('mistake')
    await expect(strict.approve(view.id, { mistake: 'wrong_nonce' })).rejects.toMatchObject({ code: 'unsupported' })
    const offer = await strict.receiveRequest(parties.createOffer())
    expect(offer).not.toHaveProperty('mistakes')
    await expect(strict.approve(offer.id, { mistake: 'expired_proof' })).rejects.toMatchObject({ code: 'unsupported' })
    expect(submitted).toHaveLength(0)
  })

  test('is not part of the request that is stored and confirmed', async () => {
    await receive()
    const view = await wallet.receiveRequest(parties.createPresentationRequest().url)
    expect(JSON.stringify(await stores.storage.getRequest(view.id))).not.toContain('mistake')
  })
})

describe('the signer', () => {
  const stored = async (): Promise<PendingRequest & PresentationRequest> => {
    await receive()
    const view = await wallet.receiveRequest(parties.createPresentationRequest().url)
    return (await stores.storage.getRequest(view.id)) as PendingRequest & PresentationRequest
  }

  test('refuses a mistake by itself', async () => {
    const verifyConfirmation = vi.fn(async () => {})
    const request = await stored()
    const { keys } = stores
    const strict = createSigner({ keys, crypto: webCrypto, verifyConfirmation })
    await expect(strict.approve(request, { mistake: 'wrong_nonce' }, undefined)).rejects.toMatchObject({
      code: 'unsupported',
    })
    expect(verifyConfirmation).not.toHaveBeenCalled()
    const allowing = createSigner({ keys, crypto: webCrypto, verifyConfirmation, allowMistakes: true })
    for (const mistake of ['wrong_session_transcript', 'something_else'] as PresentationMistake[]) {
      await expect(allowing.approve(request, { mistake }, undefined)).rejects.toMatchObject({ code: 'invalid_request' })
    }
  })

  test('gets the mistake confirmed with the rest', async () => {
    const verifyConfirmation = vi.fn(async () => {})
    const request = await stored()
    const signer = createSigner({ keys: stores.keys, crypto: webCrypto, verifyConfirmation, allowMistakes: true })
    expect((await signer.approve(request, { mistake: 'wrong_nonce' }, 'yes')).mistake).toBe('wrong_nonce')
    expect(verifyConfirmation).toHaveBeenCalledWith(request, { mistake: 'wrong_nonce' }, 'yes')
  })

  test('is not believed to have made a mistake that it does not know', async () => {
    const request = await stored()
    const { signer } = stores
    // One from before drops what it doesn't know, and then signs everything right
    stores.signer = { ...signer, approve: ({ ...request }, _, yes) => signer.approve(request, {}, yes) }
    const old = createWallet(true)
    const approval = old.approve(request.id, { mistake: 'wrong_nonce' })
    await expect(approval).rejects.toMatchObject({ code: 'unsupported', message: expect.stringContaining('signer') })
    expect(submitted).toHaveLength(0)
  })
})

/** What the test issuer says about each. */
const ISSUER_ERRORS: Record<IssuanceMistake, RegExp> = {
  wrong_proof_nonce: /invalid_nonce/,
  missing_proof_nonce: /The proof has no nonce/,
  expired_proof: /"iat"/,
  wrong_proof_key: /signature verification failed/,
  wrong_dpop_proof: /signature verification failed/,
  expired_wallet_attestation: /invalid_client_attestation/,
  revoked_wallet_attestation: /invalid_client_attestation/,
  wrong_pkce_verifier: /invalid_grant/,
}

const signIn = async (mistake?: IssuanceMistake) => {
  const view = (await wallet.receiveRequest(parties.createOffer({ grant: 'authorization_code' }))) as OfferView
  const result = await wallet.approve(view.id, { mistake })
  if (result.type !== 'authorization') throw new Error('Expected to sign in')
  return { view, result, back: await parties.signIn(result.url) }
}

describe('an issuer refuses', () => {
  test.each(ISSUANCE_MISTAKES.filter((mistake) => mistake !== 'wrong_pkce_verifier'))('%s', async (mistake) => {
    const view = (await wallet.receiveRequest(parties.createOffer())) as OfferView
    expect(view.mistakes).toContain(mistake)
    expect(view.mistakes).not.toContain('wrong_pkce_verifier')
    const keys = stores.keyCount()
    const error = await failure(wallet.approve(view.id, { mistake }))
    expect(error).toMatchObject({ code: 'issuer_error', mistake: { type: mistake, outcome: 'refused' } })
    expect(JSON.stringify(log.get(view.id)?.at(-1))).toMatch(
      new RegExp(ISSUER_ERRORS[mistake].source.replace(/"/g, '.*'))
    )
    expect(await wallet.listHistory()).toMatchObject([{ status: 'failed', mistake: { type: mistake } }])
    // Nothing is left of it
    expect(await wallet.listCredentials()).toEqual([])
    expect(stores.keyCount()).toBe(keys)
  })

  test('wrong_pkce_verifier', async () => {
    const { view, back } = await signIn('wrong_pkce_verifier')
    expect(view.mistakes).toContain('wrong_pkce_verifier')
    const error = await failure(wallet.completeAuthorization(back))
    expect(error.mistake).toEqual({ type: 'wrong_pkce_verifier', outcome: 'refused' })
    expect(await wallet.listHistory()).toMatchObject([{ status: 'failed', mistake: { outcome: 'refused' } }])
  })

  test('a mistake after the user signed in', async () => {
    const { back } = await signIn('wrong_proof_key')
    const error = await failure(wallet.completeAuthorization(back))
    expect(error.mistake).toEqual({ type: 'wrong_proof_key', outcome: 'refused' })
  })

  test('a mistake in the first request already', async () => {
    const view = await wallet.receiveRequest(parties.createOffer({ grant: 'authorization_code' }))
    const error = await failure(wallet.approve(view.id, { mistake: 'expired_wallet_attestation' }))
    expect(error.mistake).toEqual({ type: 'expired_wallet_attestation', outcome: 'refused' })
  })

  test('nothing yet, when the user signs in without a pushed request', async () => {
    parties.settings.pushedAuthorizationRequests = false
    const { view, result, back } = await signIn('expired_wallet_attestation')
    expect(result).not.toHaveProperty('mistake')
    expect(log.get(view.id)?.at(-1)).not.toHaveProperty('mistake')
    expect((await failure(wallet.completeAuthorization(back))).mistake?.outcome).toBe('refused')
  })

  test('a wrong DPoP proof only after the authorization server took it, which is not a refusal', async () => {
    parties.settings.careless = true
    const view = await wallet.receiveRequest(parties.createOffer())
    const { fetch } = parties.app
    vi.spyOn(parties.app, 'fetch').mockImplementation(async (request, ...rest) => {
      if (new URL(request.url).pathname.endsWith('/credential')) parties.settings.careless = false
      return fetch(request, ...rest)
    })
    const error = await failure(wallet.approve(view.id, { mistake: 'wrong_dpop_proof' }))
    expect(error.mistake).toEqual({ type: 'wrong_dpop_proof', outcome: 'unknown' })
  })

  test('the DPoP proof that is also for the attestation', async () => {
    parties.settings.walletAttestationMethod = 'attest_jwt_client_auth_dpop'
    const view = await wallet.receiveRequest(parties.createOffer())
    const error = await failure(wallet.approve(view.id, { mistake: 'wrong_dpop_proof' }))
    expect(error.mistake?.outcome).toBe('refused')
  })

  test('a key attestation with a wrong nonce', async () => {
    const view = (await wallet.receiveRequest(
      parties.createOffer({ configurationId: 'pid-attestation-proof' })
    )) as OfferView
    // The keys sign nothing for it
    expect(view.mistakes).not.toContain('wrong_proof_key')
    const error = await failure(wallet.approve(view.id, { mistake: 'wrong_proof_nonce' }))
    expect(error.mistake?.outcome).toBe('refused')
  })
})

describe('an issuance with a mistake', () => {
  const pending = async (mistake: IssuanceMistake) => {
    if (mistake === 'wrong_pkce_verifier') return wallet.completeAuthorization((await signIn(mistake)).back)
    const view = await wallet.receiveRequest(parties.createOffer())
    return wallet.approve(view.id, { mistake })
  }

  test.each(ISSUANCE_MISTAKES)('leaves a credential that works when the issuer accepts %s', async (mistake) => {
    parties.settings.careless = true
    parties.settings.refreshTokens = true
    const result = await pending(mistake)
    expect(result).toMatchObject({ type: 'offer', mistake: { type: mistake, outcome: 'accepted' } })
    expect((await wallet.listHistory())[0]).toMatchObject({ status: 'completed', mistake: { outcome: 'accepted' } })

    // From here on nothing is wrong any more
    parties.settings.careless = false
    const [credential] = await wallet.listCredentials()
    const { id, url } = parties.createPresentationRequest()
    await wallet.approve((await wallet.receiveRequest(url)).id)
    expect(parties.outcome(id).status).toBe('verified')
    const renewed = await wallet.renewCredential(credential?.id ?? '')
    expect(renewed).toMatchObject({ unusedCopies: 3, renewable: true })
    expect((await wallet.listHistory()).filter(({ mistake }) => mistake)).toHaveLength(1)
  })

  test('that is accepted is told to an issuer that is deferring it, and the rest goes right', async () => {
    parties.settings.careless = true
    const view = await wallet.receiveRequest(parties.createOffer({ deferSeconds: 60 }))
    await wallet.approve(view.id, { mistake: 'wrong_proof_key' })
    expect(await wallet.listHistory()).toMatchObject([{ status: 'pending', mistake: { outcome: 'accepted' } }])
    parties.settings.careless = false
    parties.finishDeferred()
    for (const deferred of await stores.storage.listDeferred()) {
      await stores.storage.saveDeferred({ ...deferred, nextCheckAt: 0 })
    }
    await wallet.checkDeferred()
    expect(await wallet.listHistory()).toMatchObject([{ status: 'completed', mistake: { type: 'wrong_proof_key' } }])
  })

  test('says nothing when it failed before the mistake was made, or because of the offer', async () => {
    const offer = parties.createOffer({ txCode: '1234' })
    const view = await wallet.receiveRequest(offer)
    const early = await failure(wallet.approve(view.id, { mistake: 'expired_proof', txCode: '0000' }))
    expect(early.mistake).toBeUndefined()
    parties.settings.careless = true
    const other = await failure(wallet.approve(view.id, { mistake: 'expired_wallet_attestation', txCode: '0000' }))
    expect(other.mistake?.outcome).toBe('unknown')
  })

  test('is only for the request that it was chosen for', async () => {
    const view = await wallet.receiveRequest(parties.createOffer())
    await failure(wallet.approve(view.id, { mistake: 'wrong_dpop_proof' }))
    expect(await wallet.approve(view.id)).not.toHaveProperty('mistake')
  })
})

test('changes a claim of a credential that discloses everything, but not its type or key', () => {
  const claims = {
    iss: 'https://issuer.example',
    vct: 'urn:test',
    cnf: { kid: '1' },
    exp: 2_000_000_000,
    name: 'Erika',
  }
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const header = encode({ alg: 'ES256', typ: 'dc+sd-jwt' })
  const [changed = '', ...rest] = changeClaim('dc+sd-jwt', `${header}.${encode(claims)}.c2ln~`).split('~')
  expect(rest).toEqual([''])
  expect(decodeJwt(changed)).toEqual({ ...claims, name: 'Erikx' })
  // The signature stays, so that it doesn't fit any more
  expect(changed.split('.')).toEqual([header, expect.any(String), 'c2ln'])
})

describe('the status list of the wallet provider', () => {
  const statusOf = async (state?: 'revoked') => {
    const { publicJwk } = await stores.keys.create()
    const { client_status: status } = decodeJwt(
      await provider.attestWallet({ clientId: 'nefolio', publicJwk, state })
    ) as { client_status: { status: { status_list: { idx: number } } } }
    return status.status.status_list.idx
  }

  test('has a revoked entry that no other attestation has', async () => {
    const revoked = await statusOf('revoked')
    expect(await statusOf('revoked')).toBe(revoked)
    vi.spyOn(crypto, 'getRandomValues').mockImplementation(
      (array) => (array as unknown as Uint32Array).fill(2 ** 32 - 1) as never
    )
    expect(await statusOf()).toBeLessThan(revoked)
  })

  test('is signed again only when it gets old', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const first = await provider.statusListJwt()
      expect(decodeProtectedHeader(first).typ).toBe('statuslist+jwt')
      vi.setSystemTime(Date.now() + 11 * 60 * 60 * 1000)
      expect(await provider.statusListJwt()).toBe(first)
      vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000)
      const second = await provider.statusListJwt()
      expect(second).not.toBe(first)
      // Whoever got the first one last can still keep it for its ttl
      const { iat = 0, exp = 0, ttl } = decodeJwt(first)
      expect(iat + 12 * 60 * 60 + Number(ttl)).toBeLessThanOrEqual(exp)
    } finally {
      vi.useRealTimers()
    }
  })
})
