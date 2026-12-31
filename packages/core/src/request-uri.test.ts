import { createAuthority, createTestParties, dnsName, MDOC_DCQL_QUERY } from '@wallet/test-parties'
import { decodeJwt, generateKeyPair, type JWTPayload, SignJWT } from 'jose'
import { beforeEach, expect, test } from 'vitest'
import { createMemoryStores } from './memory.ts'
import type { LogPart } from './protocol-log.ts'
import { walletMetadata } from './request-uri.ts'
import { Wallet } from './wallet.ts'
import { webCrypto } from './webcrypto.ts'

let parties: Awaited<ReturnType<typeof createTestParties>>
let wallet: Wallet
let requests: { method: string; url: string; body: string }[]
let logs: LogPart[]
let answer: (request: Request) => Response | undefined
/** Signs the request object again, in place of the verifier. */
let signRequest: ((payload: JWTPayload) => Promise<string>) | undefined

beforeEach(async () => {
  parties = await createTestParties({ baseUrl: 'https://parties.example' })
  requests = []
  logs = []
  answer = () => undefined
  signRequest = undefined
  wallet = new Wallet({
    ...createMemoryStores(),
    crypto: webCrypto,
    fetch: async (url, init) => {
      const request = new Request(String(url), init as RequestInit)
      requests.push({ method: request.method, url: request.url, body: await request.clone().text() })
      const response = answer(request) ?? (await parties.app.fetch(request))
      return signRequest ? new Response(await signRequest(decodeJwt(await response.text()))) : response
    },
    log: { add: async (_, part) => void logs.push(part), copy: async () => {}, delete: async () => {} },
  })
})

const receivePid = async () => wallet.approve((await wallet.receiveRequest(parties.createOffer())).id)
const signed = (options = {}) => parties.createPresentationRequest({ signed: true, post: true, ...options })

test('tells the verifier what the wallet can do, and answers its request', async () => {
  await receivePid()
  const { id, url } = signed()
  const request = await wallet.receiveRequest(url)
  expect(request).toMatchObject({ verifier: { identifier: 'x509_san_dns:parties.example', signed: true } })
  await wallet.approve(request.id)
  expect(parties.outcome(id)).toMatchObject({ status: 'verified', encrypted: true })

  expect(parties.walletMetadata).toEqual([walletMetadata('x509_san_dns:parties.example')])
  expect(requests.filter(({ url }) => url.includes('/verifier/request/'))).toMatchObject([{ method: 'POST' }])
})

test('sends a new nonce each time', async () => {
  for (let index = 0; index < 2; index++) await wallet.receiveRequest(signed().url)
  const nonces = requests.map(({ body }) => new URLSearchParams(body).get('wallet_nonce'))
  expect(new Set(nonces).size).toBe(2)
})

test.each([
  ['none', { walletNonce: 'none' }, /wallet_nonce/],
  ['another nonce', { walletNonce: 'wrong' }, /wallet_nonce/],
  ['the nonce, but a wrong signature', { invalidRequestSignature: true }, /signature/],
] as const)('refuses a request object with %s', async (_, faults, message) => {
  Object.assign(parties.faults, faults)
  const error = await wallet.receiveRequest(signed().url).catch((error) => error)
  expect(error).toMatchObject({ code: 'invalid_request', message: expect.stringMatching(message) })
})

test('refuses a nonce that it did not send', async () => {
  const { url } = signed({ post: false })
  parties.faults.walletNonce = 'wrong'
  await expect(wallet.receiveRequest(url)).rejects.toMatchObject({ code: 'invalid_request' })
  expect(requests).toMatchObject([{ method: 'GET', body: '' }])
})

test('refuses the request object of another client, an error and one that is too large', async () => {
  const { url } = signed()
  const other = url.replace('x509_san_dns%3Aparties.example', 'x509_san_dns%3Aother.example')
  await expect(wallet.receiveRequest(other)).rejects.toMatchObject({ code: 'invalid_request' })

  answer = () => new Response('no', { status: 400 })
  await expect(wallet.receiveRequest(signed().url)).rejects.toThrow('status 400')
  answer = () => new Response('x'.repeat(3 * 1024 * 1024))
  await expect(wallet.receiveRequest(signed().url)).rejects.toThrow('larger than')
})

test('refuses any other method', async () => {
  const { url } = signed()
  await expect(wallet.receiveRequest(url.replace('method=post', 'method=put'))).rejects.toMatchObject({
    code: 'invalid_request',
  })
  expect(requests).toEqual([])
})

test('does not say how to sign to a client that must not', () => {
  expect(walletMetadata('redirect_uri:https://a.example')).not.toHaveProperty(
    'request_object_signing_alg_values_supported'
  )
})

test.each(walletMetadata('x509_san_dns:a').request_object_signing_alg_values_supported ?? [])(
  'reads a request that is signed with %s, as it says',
  async (alg) => {
    const { publicKey, privateKey } = await generateKeyPair(alg, { extractable: true })
    const authority = await createAuthority('C=DE, O=Verifier, CN=Verifier CA')
    const certificate = await authority.issue(publicKey, 'C=DE, O=Verifier, CN=Verifier', [dnsName('parties.example')])
    const { url } = signed()
    signRequest = (payload) =>
      new SignJWT(payload).setProtectedHeader({ alg, typ: 'oauth-authz-req+jwt', x5c: [certificate] }).sign(privateKey)
    expect(await wallet.receiveRequest(url)).toMatchObject({ verifier: { signed: true } })
  }
)

test('has it in the protocol log', async () => {
  await wallet.receiveRequest(signed({ dcqlQuery: MDOC_DCQL_QUERY }).url)
  const nonce = new URLSearchParams(requests[0]?.body).get('wallet_nonce')
  expect(logs[0]?.steps[1]).toMatchObject({
    method: 'POST',
    request: { body: { wallet_nonce: nonce, wallet_metadata: walletMetadata('x509_san_dns:parties.example') } },
    response: { body: { payload: { wallet_nonce: nonce } } },
  })
})
