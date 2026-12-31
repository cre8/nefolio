import { createTestParties, LOGIN, PAYMENT, withCard } from '@wallet/test-parties'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createMemoryStores } from './memory.ts'
import type { LogPart } from './protocol-log.ts'
import { loadTypeMetadata } from './type-metadata.ts'
import type { PresentationView, StoredCredential } from './types.ts'
import { Wallet } from './wallet.ts'
import { webCrypto } from './webcrypto.ts'

const TYPES = 'https://parties.example/issuer/types'
const PAYMENT_TYPE = PAYMENT.type

let parties: Awaited<ReturnType<typeof createTestParties>>
let stores: ReturnType<typeof createMemoryStores>
let wallet: Wallet
let requests: string[]
let logs: LogPart[]
let answer: (url: string) => Response | undefined

beforeEach(async () => {
  parties = await createTestParties({ baseUrl: 'https://parties.example' })
  stores = createMemoryStores()
  requests = []
  logs = []
  answer = () => undefined
  wallet = new Wallet({
    ...stores,
    crypto: webCrypto,
    fetch: async (url, init) => {
      const request = new Request(String(url), init as RequestInit)
      requests.push(request.url)
      return answer(request.url) ?? parties.app.fetch(request)
    },
    log: { add: async (_, part) => void logs.push(part), copy: async () => {}, delete: async () => {} },
  })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

const typeRequests = () => requests.filter((url) => url.startsWith(TYPES)).map((url) => url.slice(TYPES.length + 1))
const receive = async (configurationId: 'card' | 'pid' = 'card') => {
  const offer = await wallet.receiveRequest(parties.createOffer({ configurationId }))
  await wallet.approve(offer.id)
  return (await stores.storage.listCredentials()).at(-1) as StoredCredential
}
const ask = async (...transactions: object[]) => {
  const { id, url } = parties.createPresentationRequest({
    signed: true,
    dcqlQuery: parties.card.dcqlQuery,
    transactionData: transactions.map(withCard),
  })
  return { sessionId: id, view: (await wallet.receiveRequest(url)) as PresentationView }
}
const card = () => parties.card.documents.card ?? {}
const account = () => parties.card.documents.account
const labelsOf = (type: object) =>
  Object.assign(card(), { transaction_data_types: { [PAYMENT_TYPE]: { schema: PAYMENT_TYPE, ...type } } })

test('gets the name, look and labels that the metadata of the issuer does not have', async () => {
  const credential = await receive()
  expect(credential).toMatchObject({
    name: 'Test payment card',
    type: `${TYPES}/card`,
    display: [
      {
        locale: 'en',
        description: 'Confirms payments',
        backgroundColor: '#065f46',
        textColor: '#ffffff',
        logo: 'https://parties.example/issuer/logo.png',
      },
      { locale: 'de', name: 'Test-Zahlungskarte' },
    ],
    // Also of the type that it extends
    claimLabels: [
      { path: ['holder'], names: [{ locale: 'en', name: 'Account holder' }] },
      { path: ['account_ending'], names: [{ locale: 'en', name: 'Last digits' }] },
    ],
  })
  expect(typeRequests()).toEqual(['card', 'account', 'card-labels'])
})

test('is loaded only after the user accepted the offer', async () => {
  await wallet.receiveRequest(parties.createOffer({ configurationId: 'card' }))
  expect(typeRequests()).toEqual([])
})

test('is not loaded for a request, nor when it is answered', async () => {
  await receive()
  requests = []
  const { sessionId, view } = await ask(PAYMENT)
  await wallet.approve(view.id)
  expect(parties.outcome(sessionId)).toMatchObject({ status: 'verified' })
  expect(typeRequests()).toEqual([])
})

test('does not load anything for a type that is not a URL', async () => {
  const credential = await receive('pid')
  expect(credential).toMatchObject({ name: 'Test PID' })
  expect(credential.transactionTypes).toBeUndefined()
  expect(typeRequests()).toEqual([])
})

test('adds to what an extended type says about the same claim', async () => {
  Object.assign(card(), { claims: [{ path: ['holder'], sd: 'always' }] })
  expect((await receive()).claimLabels).toEqual([
    { path: ['holder'], names: [{ locale: 'en', name: 'Account holder' }] },
  ])
})

test.each([
  ['is missing', () => new Response('', { status: 404 })],
  ['is not JSON', () => new Response('<html>')],
  ['is too large', () => new Response(' '.repeat(1024 * 1024 + 1))],
  ['can not be reached', () => Response.error()],
])('accepts the credential when its metadata %s', async (_, response) => {
  // Without a hash, as any other content would not match it
  parties.card.signedClaims = () => ({ vct: parties.card.vct }) as never
  answer = (url) => (url === `${TYPES}/card` ? response() : undefined)
  const credential = await receive()
  expect(credential).toMatchObject({ name: 'card', claims: { holder: 'Erika Mustermann' } })
  expect(credential.transactionTypes).toBeUndefined()
})

test('uses none of it when a type that it extends is missing', async () => {
  answer = (url) => (url === `${TYPES}/account` ? new Response('', { status: 404 }) : undefined)
  expect(await receive()).toMatchObject({ name: 'card', claimLabels: [] })
})

test('uses none of it when it is for another type', async () => {
  card().vct = `${TYPES}/other`
  expect(await receive()).toMatchObject({ name: 'card' })
})

test.each(['card', 'card-labels'])('refuses the credential when the integrity of %s does not match', async (name) => {
  answer = (url) =>
    url === `${TYPES}/${name}` ? Response.json({ ...parties.card.documents[name], name: 'Changed' }) : undefined
  await expect(receive()).rejects.toMatchObject({ code: 'issuer_error', message: expect.stringContaining('the hash') })
  expect(await wallet.listCredentials()).toEqual([])
})

test('checks the integrity of a type that is extended', async () => {
  card()['extends#integrity'] = `sha256-${'A'.repeat(43)}=`
  await expect(receive()).rejects.toMatchObject({ code: 'issuer_error' })
})

test('refuses a type that extends itself', async () => {
  Object.assign(account() ?? {}, { extends: parties.card.vct })
  await expect(receive()).rejects.toThrow('extends itself')
  expect(typeRequests()).toEqual(['card', 'account'])
})

test('gives up when too many types extend each other', async () => {
  for (let index = 0; index < 9; index++) {
    parties.card.documents[`t${index}`] = { vct: `${TYPES}/t${index}`, extends: `${TYPES}/t${index + 1}` }
  }
  Object.assign(account() ?? {}, { extends: `${TYPES}/t0` })
  expect(await receive()).toMatchObject({ name: 'card' })
  expect(typeRequests()).toHaveLength(5)
})

test('does not load what is not on https', async () => {
  card().extends = 'http://parties.example/issuer/types/account'
  expect(await receive()).toMatchObject({ name: 'card' })
  expect(typeRequests()).toEqual(['card'])
})

test('keeps what it knew when the metadata can not be loaded for a renewal', async () => {
  parties.settings.refreshTokens = true
  parties.card.signedClaims = () => ({ vct: parties.card.vct }) as never
  const { id } = await receive()
  answer = (url) => (url.startsWith(TYPES) ? new Response('', { status: 503 }) : undefined)
  expect(await wallet.renewCredential(id)).toMatchObject({ name: 'Test payment card' })
  const [renewed] = await stores.storage.listCredentials()
  expect(renewed?.transactionTypes).toMatchObject([{ type: PAYMENT_TYPE }])
})

test('takes the look that the issuer has by now, also when the metadata can not be loaded for a renewal', async () => {
  parties.settings.refreshTokens = true
  parties.settings.identifyIssuer = false
  parties.card.signedClaims = () => ({ vct: parties.card.vct }) as never
  const { id } = await receive()
  const issuerUrl = 'https://parties.example/.well-known/openid-credential-issuer/issuer'
  const metadata = await (await parties.app.fetch(new Request(issuerUrl))).json()
  metadata.credential_configurations_supported.card.credential_metadata = { display: [{ name: 'New name' }] }
  answer = (url) => {
    if (url === issuerUrl) return Response.json(metadata)
    return url.startsWith(TYPES) ? new Response('', { status: 503 }) : undefined
  }
  expect(await wallet.renewCredential(id)).toMatchObject({
    name: 'New name',
    display: [{ name: 'New name' }],
    claimLabels: [{ path: ['holder'] }, { path: ['account_ending'] }],
  })
  const [renewed] = await stores.storage.listCredentials()
  expect(renewed?.transactionTypes).toMatchObject([{ type: PAYMENT_TYPE }])
})

test('has one time limit for all documents, and accepts the credential without them', async () => {
  const limit = new AbortController()
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal)
  const signals: unknown[] = []
  const load = vi.fn((url: string, init?: { signal?: AbortSignal }) => {
    signals.push(init?.signal)
    if (url.endsWith('/account')) limit.abort()
    init?.signal?.throwIfAborted()
    return parties.app.fetch(new Request(url))
  })
  const options = { fetch: load as never, crypto: webCrypto }
  expect(await loadTypeMetadata({ vct: parties.card.vct }, options)).toBeUndefined()
  expect(signals).toEqual([limit.signal, limit.signal])
  expect(timeout).toHaveBeenCalledOnce()
})

test('tells with a transaction what the issuer allows and says', async () => {
  await receive()
  const { view } = await ask(PAYMENT)
  expect(view.transactionQueries).toEqual([['card']])
  expect(view.queries[0]?.options[0]?.transactionTypes).toEqual([
    {
      type: PAYMENT_TYPE,
      title: [
        { locale: 'en', name: 'Card payment' },
        { locale: 'de', name: 'Kartenzahlung' },
      ],
      hint: [expect.objectContaining({ locale: 'en' }), expect.objectContaining({ locale: 'de' })],
      claimLabels: [
        {
          path: ['payload', 'transaction_id'],
          names: [
            { locale: 'en', name: 'Order' },
            { locale: 'de', name: 'Bestellung' },
          ],
        },
      ],
    },
  ])
  // What is signed comes from the request alone
  expect(view.transactions).toEqual([{ type: PAYMENT_TYPE, payload: PAYMENT.payload }])
})

test('leaves it to the user to confirm what the issuer does not allow', async () => {
  await receive()
  const { sessionId, view } = await ask(LOGIN)
  expect(view.queries[0]?.options[0]?.transactionTypes).toEqual([])
  await wallet.approve(view.id)
  expect(parties.outcome(sessionId)).toMatchObject({ status: 'verified' })
})

test('says nothing about transactions when there are none', async () => {
  await receive()
  const { url } = parties.createPresentationRequest({ signed: true, dcqlQuery: parties.card.dcqlQuery })
  const view = (await wallet.receiveRequest(url)) as PresentationView
  expect(view.transactionQueries).toBeUndefined()
  expect(view.queries[0]?.options[0]?.transactionTypes).toBeUndefined()
})

test('cleans the labels of the issuer', async () => {
  labelsOf({
    claims: [
      { path: ['payload', 'amount'], display: [{ lang: 'en', label: '\u202e00.1€\u2066\n\n\nTotal\u0000' }] },
      { path: ['payload', 'payee'], display: [{ lang: 'en', label: '\u200b \n' }] },
      { path: 'payload', display: [{ label: 'No path' }] },
    ],
    ui_labels: { transaction_title: [{ lang: 'en', value: 'x'.repeat(500) }], security_hint: 'Not a list' },
  })
  expect((await receive()).transactionTypes).toEqual([
    {
      type: PAYMENT_TYPE,
      title: [{ locale: 'en', name: `${'x'.repeat(49)}…` }],
      hint: [],
      claimLabels: [{ path: ['payload', 'amount'], names: [{ locale: 'en', name: '00.1€ Total' }] }],
    },
  ])
})

test('allows a transaction also when its labels can not be loaded', async () => {
  labelsOf({ ui_labels_uri: `${TYPES}/missing`, claims_uri: `${TYPES}/missing` })
  expect((await receive()).transactionTypes).toEqual([{ type: PAYMENT_TYPE, title: [], hint: [], claimLabels: [] }])
})

test('shows an image only when it has the hash of the metadata', async () => {
  const url = 'https://parties.example/issuer/logo.png'
  const logo = (integrity: string) =>
    Object.assign(card(), {
      display: [
        { locale: 'en', name: 'Card', rendering: { simple: { logo: { uri: url, 'uri#integrity': integrity } } } },
      ],
    })
  const bytes = await (await parties.app.fetch(new Request(url))).arrayBuffer()
  logo(`sha384-${Buffer.from(await crypto.subtle.digest('SHA-384', bytes)).toString('base64')}`)
  const right = await receive()
  const image = await wallet.fetchImage(right.id, url)
  expect(await image?.arrayBuffer()).toEqual(bytes)
  expect(image?.headers.get('content-type')).toBe('image/png')

  logo(`sha256-${'A'.repeat(43)}=`)
  const wrong = await receive()
  expect(await wallet.fetchImage(wrong.id, url)).toBeUndefined()

  // Also when another language has the same image without a hash
  const display = card().display as object[]
  display.unshift({ locale: 'de', name: 'Karte', rendering: { simple: { logo: { uri: url } } } })
  const both = await receive()
  expect(await wallet.fetchImage(both.id, url)).toBeUndefined()
})

test('has it in the protocol log', async () => {
  await receive()
  const bodies = logs.flatMap(({ steps }) =>
    steps.flatMap((step) => (step.type === 'exchange' && step.url.startsWith(TYPES) ? [step.response?.body] : []))
  )
  expect(bodies).toMatchObject([
    {
      extends: `${TYPES}/account`,
      category: 'urn:eu:europa:ec:eudi:sua:sca',
      claims: [{ path: ['account_ending'], display: [{ label: 'Last digits' }] }],
      transaction_data_types: { [PAYMENT_TYPE]: { ui_labels_uri: `${TYPES}/card-labels` } },
    },
    { vct: `${TYPES}/account` },
    { transaction_title: [{ value: 'Card payment' }, { value: 'Kartenzahlung' }] },
  ])
})
