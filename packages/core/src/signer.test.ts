import { base64url, hex, stringToBytes } from '@owf/identity-common'
import { DeviceResponse } from '@owf/mdoc'
import { createTestParties, DEFAULT_DCQL_QUERY, MDOC_DCQL_QUERY } from '@wallet/test-parties'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { createMemoryStores } from './memory.ts'
import { createSigner } from './signer.ts'
import type { PresentationRequest, StoredCredential } from './types.ts'
import { Wallet } from './wallet.ts'
import { webCrypto } from './webcrypto.ts'

/** What someone who took over the wallet could ask of the signer. */
let parties: Awaited<ReturnType<typeof createTestParties>>
let stores: ReturnType<typeof createMemoryStores>
let wallet: Wallet

beforeEach(async () => {
  parties = await createTestParties({ baseUrl: 'https://parties.example' })
  stores = createMemoryStores()
  wallet = new Wallet({
    ...stores,
    crypto: webCrypto,
    fetch: async (url, init) => parties.app.fetch(new Request(String(url), init as RequestInit)),
  })
})

const receive = async (configurationId?: 'pid' | 'pid-mdoc' | 'pid-unbound') => {
  const offer = await wallet.receiveRequest(parties.createOffer({ configurationId }))
  await wallet.approve(offer.id)
}

async function ask(dcqlQuery?: unknown, responseMode: 'direct_post' | 'direct_post.jwt' = 'direct_post') {
  const { id: sessionId, url } = parties.createPresentationRequest({ dcqlQuery, responseMode })
  const { id } = await wallet.receiveRequest(url)
  const request = (await stores.storage.getRequest(id)) as PresentationRequest
  const [query] = request.view.queries
  const [credential] = (await stores.storage.listCredentials()) as [StoredCredential]
  const [copy] = credential.copies
  const shown = Object.entries(query?.options[0]?.disclosedClaims ?? {})
  const claims = shown.flatMap(([name, value]) =>
    credential.format === 'mso_mdoc' ? Object.keys(value as object).map((element) => [name, element]) : [[name]]
  )
  return {
    sessionId,
    request,
    copy: {
      queryId: query?.queryId ?? '',
      credentialId: credential.id,
      encoded: copy?.encoded ?? '',
      keyId: copy?.keyId ?? '',
      claims: claims.map((path) => ({ path })),
    },
  }
}

const jwt = (header: object) =>
  stringToBytes(`${base64url.encode(stringToBytes(JSON.stringify(header)))}.${base64url.encode(stringToBytes('{}'))}`)

test.each(['openid4vci-proof+jwt', 'dpop+jwt', 'oauth-client-attestation-pop+jwt'])(
  'signs a %s without the user',
  async (typ) => {
    const { keyId, publicJwk } = await stores.signer.createKey()
    const data = jwt({ typ, alg: 'ES256' })
    const signature = await stores.signer.signForIssuance(keyId, data)
    expect(await webCrypto.verify({ alg: 'ES256', publicJwk, data, signature })).toBe(true)
  }
)

test.each([
  ['the proof of an SD-JWT VC', jwt({ typ: 'kb+jwt', alg: 'ES256' })],
  ['a JWT of an unknown type', jwt({ alg: 'ES256' })],
  ['another algorithm', jwt({ typ: 'dpop+jwt', alg: 'none' })],
  ['more than a JWT', stringToBytes(`${new TextDecoder().decode(jwt({ typ: 'dpop+jwt', alg: 'ES256' }))}.e30`)],
  ['the start of a signature for an mdoc', new Uint8Array([0x84, 0x6a, ...stringToBytes('Signature1'), 0x2e, 0x40])],
  ['nothing', new Uint8Array()],
])('does not sign %s without the user', async (_, data) => {
  const { keyId } = await stores.signer.createKey()
  const sign = vi.spyOn(stores.keys, 'sign')
  await expect(stores.signer.signForIssuance(keyId, data)).rejects.toThrow('only signs this for a confirmed')
  expect(sign).not.toHaveBeenCalled()
})

test('does not sign a presentation that was not confirmed', async () => {
  await receive()
  const { request } = await ask()
  const sign = vi.spyOn(stores.keys, 'sign')
  const verifyConfirmation = vi.fn(async () => {
    throw new Error('Not confirmed')
  })
  const signer = createSigner({ keys: stores.keys, crypto: webCrypto, verifyConfirmation })
  await expect(signer.approve(request, { choices: [0] }, 'confirmation')).rejects.toThrow('Not confirmed')
  expect(verifyConfirmation).toHaveBeenCalledWith(request, { choices: [0] }, 'confirmation')
  expect(sign).not.toHaveBeenCalled()
})

test.each([
  ['pid', undefined],
  ['pid-mdoc', MDOC_DCQL_QUERY],
] as const)('only signs what was confirmed, and once (%s)', async (configurationId, query) => {
  await receive(configurationId)
  const { request, copy } = await ask(query)
  const sign = vi.spyOn(stores.keys, 'sign')

  const refused = [
    { ...copy, credentialId: 'another' },
    { ...copy, queryId: 'another' },
  ]
  for (const other of refused) {
    const approved = await stores.signer.approve(request, {}, undefined)
    await expect(approved.present(other)).rejects.toThrow('did not confirm')
  }
  // Fewer claims than were shown also differ from what the user confirmed
  const fewer = await stores.signer.approve(request, {}, undefined)
  await expect(fewer.present({ ...copy, claims: copy.claims.slice(1) })).rejects.toMatchObject({
    code: 'request_not_found',
  })
  expect(sign).not.toHaveBeenCalled()

  const approved = await stores.signer.approve(request, {}, undefined)
  const results = await Promise.allSettled([approved.present(copy), approved.present(copy)])
  expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'rejected'])
  expect(sign).toHaveBeenCalledTimes(1)
})

test('does not sign for more claims than were shown', async () => {
  await receive()
  const { request, copy } = await ask()
  const { claims } = (await stores.storage.listCredentials())[0] as StoredCredential
  const hidden = ['nationalities', 'birthdate', 'given_name', 'family_name'].find(
    (name) => name in claims && !copy.claims.some(({ path }) => path[0] === name)
  )
  expect(hidden).toBeDefined()
  const sign = vi.spyOn(stores.keys, 'sign')
  const approved = await stores.signer.approve(request, {}, undefined)
  const more = { ...copy, claims: [...copy.claims, { path: [hidden as string] }] }
  await expect(approved.present(more)).rejects.toMatchObject({ code: 'request_not_found' })
  expect(sign).not.toHaveBeenCalled()
})

test('signs for the verifier and the nonce of the request', async () => {
  await receive()
  const { request, copy } = await ask()
  const approved = await stores.signer.approve(request, {}, undefined)
  const proof = (await approved.present(copy)).split('~').at(-1) ?? ''
  const payload = JSON.parse(new TextDecoder().decode(base64url.decode(proof.split('.')[1] ?? '')))
  expect(payload).toMatchObject({
    aud: (request as { clientId?: string }).clientId,
    nonce: (request.request as { nonce?: string }).nonce,
  })
})

/** What the signer returned, sent like the wallet does. */
async function outcomeOf(sessionId: string, request: PresentationRequest, response: string) {
  const { response_uri: url } = request.request as { response_uri: string }
  await parties.app.request(url, { method: 'POST', body: new URLSearchParams({ response }) })
  return parties.outcome(sessionId)
}

describe.each([
  ['pid', undefined],
  ['pid-mdoc', MDOC_DCQL_QUERY],
] as const)('for an encrypted response (%s)', (configurationId, query) => {
  beforeEach(() => receive(configurationId))

  test('gives out nothing but that response', async () => {
    const { sessionId, request, copy } = await ask(query, 'direct_post.jwt')
    const sign = vi.spyOn(stores.keys, 'sign')
    const approved = await stores.signer.approve(request, {}, undefined)
    await expect(approved.present(copy)).rejects.toThrow('only gives out the encrypted response')
    expect(sign).not.toHaveBeenCalled()

    const results = await Promise.allSettled([approved.respond([copy]), approved.respond([copy])])
    expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'rejected'])
    expect(sign).toHaveBeenCalledTimes(1)
    const [result] = results
    if (result?.status !== 'fulfilled') throw new Error('No response')
    expect(await outcomeOf(sessionId, request, result.value.response)).toMatchObject({
      status: 'verified',
      encrypted: true,
    })
  })

  test('says what is in it, but without the signature', async () => {
    const { request, copy } = await ask(query, 'direct_post.jwt')
    const sign = vi.spyOn(stores.keys, 'sign')
    const approved = await stores.signer.approve(request, {}, undefined)
    const { content } = await approved.respond([copy])
    const signature = base64url.encode((await sign.mock.results[0]?.value) as Uint8Array)
    const [presentation = ''] = Object.values(JSON.parse(content).vp_token as Record<string, string[]>).flat()
    if (configurationId === 'pid') {
      expect(presentation).toMatch(/~[\w-]+\.[\w-]+\.withheld$/)
      expect(content).not.toContain(signature)
    } else {
      const [document] = DeviceResponse.fromEncodedForOid4Vp(presentation).documents ?? []
      expect(document?.deviceSigned.deviceAuth.deviceSignature?.signature).toEqual(new Uint8Array(64))
      expect(hex.encode(base64url.decode(presentation))).not.toContain(hex.encode(base64url.decode(signature)))
    }
  })

  test('only has what was shown', async () => {
    const { request, copy } = await ask(query, 'direct_post.jwt')
    const { claims } = (await stores.storage.listCredentials())[0] as StoredCredential
    const [namespace = ''] = configurationId === 'pid' ? [] : Object.keys(claims)
    const all = Object.keys(namespace ? (claims[namespace] as object) : claims)
    const more = { ...copy, claims: all.map((name) => ({ path: namespace ? [namespace, name] : [name] })) }
    const sign = vi.spyOn(stores.keys, 'sign')
    for (const other of [more, { ...copy, claims: copy.claims.slice(1) }]) {
      const approved = await stores.signer.approve(request, {}, undefined)
      await expect(approved.respond([other])).rejects.toMatchObject({ code: 'request_not_found' })
    }
    const { keyId: _, ...withoutKey } = copy
    const refused = [[], [copy, copy], [{ ...copy, credentialId: 'another' }], [withoutKey]]
    for (const copies of refused) {
      const approved = await stores.signer.approve(request, {}, undefined)
      await expect(approved.respond(copies)).rejects.toThrow()
    }
    expect(sign).not.toHaveBeenCalled()
  })

  test('uses the key that was confirmed', async () => {
    const { sessionId, request, copy } = await ask(query, 'direct_post.jwt')
    const { publicJwk } = await webCrypto.createDecryptionKey()
    const changed = structuredClone(request)
    const approved = await stores.signer.approve(changed, {}, undefined)
    const payload = changed.request as { response_mode: string; client_metadata: { jwks: { keys: object[] } } }
    payload.client_metadata.jwks.keys = [{ ...publicJwk, use: 'enc', alg: 'ECDH-ES' }]
    payload.response_mode = 'direct_post'
    await expect(approved.present(copy)).rejects.toThrow('only gives out the encrypted response')
    const { response } = await approved.respond([copy])
    expect(await outcomeOf(sessionId, request, response)).toMatchObject({ status: 'verified' })
  })

  test('is refused when the request is not for one, or has no key', async () => {
    const { request, copy } = await ask(query)
    const approved = await stores.signer.approve(request, {}, undefined)
    await expect(approved.respond([copy])).rejects.toThrow('is not encrypted')

    const encrypted = await ask(query, 'direct_post.jwt')
    ;(encrypted.request.request as { client_metadata: object }).client_metadata = {
      jwks_uri: 'https://parties.example/jwks',
    }
    const withoutKey = await stores.signer.approve(encrypted.request, {}, undefined)
    await expect(withoutKey.respond([encrypted.copy])).rejects.toMatchObject({ code: 'unsupported' })
  })
})

test('needs all credentials for an encrypted response, also one without a key', async () => {
  await receive()
  await receive('pid-unbound')
  const [pid] = DEFAULT_DCQL_QUERY.credentials
  const dcqlQuery = {
    credentials: [pid, { ...pid, id: 'other', require_cryptographic_holder_binding: false }],
  }
  const { sessionId, request, copy } = await ask(dcqlQuery, 'direct_post.jwt')
  const unbound = (await stores.storage.listCredentials()).find(({ copies }) => copies[0]?.keyId === undefined)
  const other = {
    ...copy,
    queryId: 'other',
    credentialId: unbound?.id ?? '',
    encoded: unbound?.copies[0]?.encoded ?? '',
  }
  const selection = { selection: { other: other.credentialId } }
  const approve = () => stores.signer.approve(request, selection, undefined)

  await expect((await approve()).respond([copy])).rejects.toThrow('needs all credentials')
  const { response } = await (await approve()).respond([copy, { ...other, keyId: undefined }])
  const outcome = await outcomeOf(sessionId, request, response)
  expect(outcome).toMatchObject({ status: 'verified', presentations: [{ id: 'pid' }, { id: 'other' }] })
})

test('gives out nothing but the encrypted response for the protocol org-iso-mdoc', async () => {
  await receive('pid-mdoc')
  const origin = 'https://parties.example'
  const { id, request: sent } = await parties.createIsoMdocDcApiRequest({ origin })
  const view = await wallet.receiveDcApiRequest({ ...sent, origin })
  const request = (await stores.storage.getRequest(view.id)) as PresentationRequest
  const { copy: other } = await ask(MDOC_DCQL_QUERY)
  const copy = { ...other, queryId: 'document-1' }
  const approved = await stores.signer.approve(request, {}, undefined)
  await expect(approved.present(copy)).rejects.toThrow('only gives out the encrypted response')
  const { response, content } = await approved.respond([copy])
  const [document] = DeviceResponse.decode(base64url.decode(content)).documents ?? []
  expect(document?.deviceSigned.deviceAuth.deviceSignature?.signature).toEqual(new Uint8Array(64))
  expect(await parties.completeDcApi(id, { response })).toMatchObject({ status: 'verified' })
})

test.each([{}, { jwks_uri: 'https://parties.example/jwks' }])(
  'the wallet refuses a request for an encrypted response without a key (%o)',
  async (metadata) => {
    const { url } = parties.createPresentationRequest({ extraParams: { client_metadata: metadata } })
    await expect(wallet.receiveRequest(url)).rejects.toMatchObject({ code: 'unsupported' })
  }
)
