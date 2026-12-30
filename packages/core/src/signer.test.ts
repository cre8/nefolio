import { base64url, stringToBytes } from '@owf/identity-common'
import { createTestParties, MDOC_DCQL_QUERY } from '@wallet/test-parties'
import { beforeEach, expect, test, vi } from 'vitest'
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

const receive = async (configurationId?: 'pid' | 'pid-mdoc') => {
  const offer = await wallet.receiveRequest(parties.createOffer({ configurationId }))
  await wallet.approve(offer.id)
}

async function ask(dcqlQuery?: unknown) {
  const { url } = parties.createPresentationRequest({ dcqlQuery })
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
