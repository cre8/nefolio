import { createTestParties, MDOC_DCQL_QUERY } from '@wallet/test-parties'
import { beforeEach, expect, test, vi } from 'vitest'
import { createMemoryStores } from './memory.ts'
import type { LogPart, LogStep, ProtocolLog } from './protocol-log.ts'
import { Wallet } from './wallet.ts'
import { webCrypto } from './webcrypto.ts'

let parties: Awaited<ReturnType<typeof createTestParties>>
let logs: Map<string, LogPart[]>
let log: ProtocolLog
let intercept: (request: Request) => Promise<Response> | undefined

const createWallet = () =>
  new Wallet({
    ...createMemoryStores(),
    crypto: webCrypto,
    redirectUri: 'https://wallet.example/callback',
    fetch: async (url, init) => {
      const request = new Request(String(url), init as RequestInit)
      return (await intercept(request)) ?? parties.app.fetch(request)
    },
    log,
  })

beforeEach(async () => {
  parties = await createTestParties({ baseUrl: 'https://parties.example' })
  intercept = () => undefined
  logs = new Map()
  log = {
    add: async (id, part, { replace } = {}) => {
      const others = (logs.get(id) ?? []).filter(({ action }) => !replace || action !== part.action)
      logs.set(id, [...others, part])
    },
    copy: async (from, to) => {
      logs.set(to, [...(logs.get(from) ?? [])])
    },
    delete: async (id) => {
      logs.delete(id)
    },
  }
})

const failureOf = (action: Promise<unknown>) =>
  action.then(
    () => expect.unreachable(),
    (error) => error as Error & { logId?: string; code?: string }
  )
const stepsOf = (id = '', action?: string): LogStep[] =>
  (logs.get(id) ?? []).filter((part) => !action || part.action === action).flatMap(({ steps }) => steps)
const urlsOf = (id?: string, action?: string) =>
  stepsOf(id, action).flatMap((step) => (step.type === 'exchange' ? [new URL(step.url).pathname] : []))

test('keeps the steps of an offer under the id of its history entry', async () => {
  const wallet = createWallet()
  const offer = await wallet.receiveRequest(parties.createOffer())
  await wallet.approve(offer.id)
  const [entry] = await wallet.listHistory()

  expect([...logs.keys()]).toEqual([entry?.id])
  expect(logs.get(offer.id)).toMatchObject([
    { flow: 'offer', action: 'receive', party: 'https://parties.example/issuer' },
    { flow: 'offer', action: 'approve' },
  ])
  expect(stepsOf(offer.id)[0]).toMatchObject({ type: 'received', address: 'openid-credential-offer://' })
  expect(urlsOf(offer.id, 'approve')).toEqual(
    ['token', 'nonce', 'credential', 'notification'].map((p) => `/issuer/${p}`)
  )

  await wallet.deleteHistoryEntry(offer.id)
  expect(logs.size).toBe(0)
})

test('names the log of a request that can not be shown, with all causes', async () => {
  intercept = (request) =>
    request.url.includes('openid-credential-issuer') ? Promise.reject(new TypeError('fetch failed')) : undefined
  const wallet = createWallet()
  const error = await failureOf(wallet.receiveRequest(parties.createOffer()))
  expect(await wallet.listHistory()).toEqual([])
  expect(stepsOf(error.logId)).toMatchObject([
    { type: 'received' },
    { type: 'exchange', failure: 'fetch failed' },
    // The other place where the metadata can be
    { type: 'exchange', failure: 'fetch failed' },
    { type: 'error', code: error.code, messages: expect.arrayContaining([expect.stringContaining('fetch failed')]) },
  ])
  expect(stepsOf(error.logId)[1]).not.toHaveProperty('status')
})

test('shows what the issuer answered when it refuses', async () => {
  const wallet = createWallet()
  const offer = await wallet.receiveRequest(parties.createOffer({ txCode: '1234' }))
  const error = await failureOf(wallet.approve(offer.id, { txCode: '9876' }))
  expect(error.logId).toBe(offer.id)
  expect(stepsOf(offer.id, 'approve')).toMatchObject([
    { status: 400, request: { body: { tx_code: '[hidden]' } }, response: { body: { error: expect.any(String) } } },
    { type: 'error', code: 'issuer_error' },
  ])
  // Without the keys, times and nonces, as those can have the same digits
  const texts = JSON.stringify([...logs], (name, value) =>
    typeof value === 'number' || ['x', 'y', 'c_nonce', 'nonce'].includes(name) ? undefined : value
  )
  expect(texts).toContain('tx_code')
  expect(texts).not.toMatch(/9876|1234/)
})

test('says what is wrong with a credential response that can not be read', async () => {
  const wallet = createWallet()
  const offer = await wallet.receiveRequest(parties.createOffer())
  intercept = (request) =>
    request.url.endsWith('/credential')
      ? Promise.resolve(Response.json({ transaction_id: 'abc', interval: { name: 'Erika' } }))
      : undefined
  await failureOf(wallet.approve(offer.id))
  const messages = stepsOf(offer.id, 'approve').flatMap((step) => (step.type === 'error' ? step.messages : []))
  expect(messages.at(-1)).toMatch(/interval: expected number, received object/)
  expect(JSON.stringify([...logs])).not.toContain('Erika')
})

test('does not mix requests that run at once', async () => {
  const wallet = createWallet()
  const offers = await Promise.all([1, 2, 3].map(() => wallet.receiveRequest(parties.createOffer())))
  await Promise.all(offers.map(({ id }) => wallet.approve(id)))
  for (const { id } of offers) {
    expect(urlsOf(id, 'approve')).toEqual(
      ['token', 'nonce', 'credential', 'notification'].map((path) => `/issuer/${path}`)
    )
  }
})

test('goes on when the log can not be written, and says nothing about its content', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  log.add = async () => {
    throw new Error('Failed query, params: secret')
  }
  const wallet = createWallet()
  const offer = await wallet.receiveRequest(parties.createOffer())
  expect(await wallet.approve(offer.id)).toMatchObject({ type: 'offer' })
  expect((await failureOf(wallet.receiveRequest('openid4vp://?client_id=x'))).logId).toBeUndefined()
  expect(warn).toHaveBeenCalled()
  expect(JSON.stringify(warn.mock.calls)).not.toContain('secret')
  warn.mockRestore()
})

test('keeps only the last failure of a renewal, and none once it worked', async () => {
  parties.settings.refreshTokens = true
  const wallet = createWallet()
  await wallet.approve((await wallet.receiveRequest(parties.createOffer())).id)
  const [credential] = await wallet.listCredentials()
  const id = credential?.id ?? ''

  intercept = (request) =>
    request.url.endsWith('/token')
      ? Promise.resolve(Response.json({ error: 'server_error' }, { status: 500 }))
      : undefined
  for (let round = 0; round < 2; round++) expect((await failureOf(wallet.renewCredential(id))).logId).toBe(id)
  expect(logs.get(id)).toMatchObject([{ flow: 'renewal', action: 'renew' }])

  intercept = () => undefined
  await wallet.renewCredential(id)
  expect(logs.has(id)).toBe(false)
  const entry = (await wallet.listHistory()).find(({ renewed }) => renewed)
  expect(logs.get(entry?.id ?? '')).toMatchObject([{ flow: 'renewal' }])
})

test('forgets that a renewal had to wait for the issuer, once that is done', async () => {
  parties.settings.refreshTokens = true
  const wallet = createWallet()
  await wallet.approve((await wallet.receiveRequest(parties.createOffer())).id)
  const id = (await wallet.listCredentials())[0]?.id ?? ''
  parties.settings.deferSeconds = 100 * 60 * 60
  await wallet.renewCredential(id)
  // Such as from another client
  expect((await failureOf(wallet.renewCredential(id))).logId).toBe(id)

  parties.finishDeferred()
  vi.useFakeTimers({ now: Date.now() + 24 * 60 * 60_000, toFake: ['Date'] })
  expect(await wallet.checkDeferred()).toMatchObject({ changed: true })
  vi.useRealTimers()
  expect(logs.has(id)).toBe(false)
})

test('shows how a deferred credential started and ended, without the checks in between', async () => {
  const wallet = createWallet()
  const offer = await wallet.receiveRequest(parties.createOffer({ deferSeconds: 100 * 60 * 60 }))
  await wallet.approve(offer.id)
  const [deferred] = await wallet.listHistory()
  const id = deferred?.id ?? ''
  expect(id).not.toBe(offer.id)
  // Moved, as the offer has no entry of its own
  expect([...logs.keys()]).toEqual([id])

  vi.useFakeTimers({ now: Date.now() + 24 * 60 * 60_000, toFake: ['Date'] })
  await wallet.checkDeferred()
  expect(logs.get(id)?.map(({ action }) => action)).toEqual(['receive', 'approve'])
  parties.finishDeferred()
  vi.setSystemTime(Date.now() + 24 * 60 * 60_000)
  await wallet.checkDeferred()
  vi.useRealTimers()
  expect(logs.get(id)?.map(({ action }) => action)).toEqual(['receive', 'approve', 'check'])
})

test('keeps one log for an offer with a sign-in', async () => {
  const wallet = createWallet()
  const offer = await wallet.receiveRequest(parties.createOffer({ grant: 'authorization_code' }))
  const { url } = (await wallet.approve(offer.id)) as { url: string }
  await wallet.completeAuthorization(await parties.signIn(url))
  expect(logs.get(offer.id)?.map(({ action }) => action)).toEqual(['receive', 'approve', 'complete'])

  // The state is not known
  const error = await failureOf(wallet.completeAuthorization('https://wallet.example/callback?code=abc&state=def'))
  expect(stepsOf(error.logId)).toMatchObject([
    { type: 'received', data: { code: '[hidden]', state: '[hidden]' } },
    { type: 'error', code: 'request_not_found' },
  ])
})

test.each(['pid', 'pid-mdoc'] as const)('shows what the signer encrypted for the verifier (%s)', async (id) => {
  const wallet = createWallet()
  await wallet.approve((await wallet.receiveRequest(parties.createOffer({ configurationId: id }))).id)
  const { url } = parties.createPresentationRequest({ dcqlQuery: id === 'pid' ? undefined : MDOC_DCQL_QUERY })
  const view = await wallet.receiveRequest(url)
  await wallet.approve(view.id)
  const presentation =
    id === 'pid'
      ? { $type: 'SD-JWT VC', keyBinding: { header: { typ: 'kb+jwt' }, payload: { nonce: expect.any(String) } } }
      : { $type: 'DeviceResponse', documents: [{ docType: 'eu.europa.ec.eudi.pid.1' }] }
  const [step] = stepsOf(view.id, 'approve')
  expect(step).toMatchObject({
    request: {
      body: { response: { $type: 'JWE', content: { state: '[hidden]', vp_token: { [id]: [presentation] } } } },
    },
  })
  expect(JSON.stringify(step)).not.toMatch(/missing|withheld|Erika/)
})

test('shows what goes back to a website', async () => {
  const wallet = createWallet()
  await wallet.approve((await wallet.receiveRequest(parties.createOffer({ configurationId: 'pid-mdoc' }))).id)
  const { request } = await parties.createIsoMdocDcApiRequest({ origin: 'https://site.example' })
  const view = await wallet.receiveDcApiRequest({ ...request, origin: 'https://site.example' })
  await wallet.approve(view.id)
  expect(stepsOf(view.id)).toMatchObject([
    {
      type: 'received',
      protocol: 'org-iso-mdoc',
      origin: 'https://site.example',
      data: { deviceRequest: { documents: [{}] } },
    },
    {
      type: 'returned',
      data: { response: { $type: 'DeviceResponse', documents: [{ docType: 'eu.europa.ec.eudi.pid.1' }] } },
    },
  ])
})

test('leaves out a body that is too large, and does not wait for one that does not end', async () => {
  const endless = new ReadableStream({ start: (controller) => controller.enqueue(new TextEncoder().encode('{')) })
  intercept = (request) =>
    request.url.endsWith('/notification')
      ? Promise.resolve(new Response(endless))
      : request.url.includes('oauth-authorization-server')
        ? Promise.resolve(new Response(`"${'x'.repeat(600_000)}"`, { status: 500 }))
        : undefined
  const error = await failureOf(createWallet().receiveRequest(parties.createOffer()))
  const step = stepsOf(error.logId).find((step) => step.type === 'exchange' && step.status === 500)
  expect(step).toMatchObject({ response: { body: expect.stringContaining('left out') } })
})

test('has no log for the address of an issuer that works', async () => {
  const wallet = createWallet()
  await wallet.receiveRequest('https://parties.example/issuer')
  await wallet.describeIssuer('https://parties.example/issuer')
  expect(logs.size).toBe(0)
  const error = await failureOf(wallet.receiveRequest('https://parties.example/nobody'))
  expect(logs.get(error.logId ?? '')).toMatchObject([{ flow: 'issuer' }])
})

test('keeps everything next to it when that is wanted, but no query of the storage and where a redirect led', async () => {
  const all: LogStep[] = []
  const { add } = log
  log = {
    ...log,
    keepsAll: true,
    add: async (id, part, options) => {
      all.push(...(options?.full?.steps ?? []))
      await add(id, part, options)
    },
  }
  intercept = (request) => {
    if (!request.url.includes('openid-credential-issuer')) return undefined
    const response = Response.json({ secret: 'value' })
    Object.defineProperties(response, { redirected: { value: true }, url: { value: 'https://b.example/' } })
    return Promise.resolve(response)
  }
  const error = await failureOf(createWallet().receiveRequest(parties.createOffer()))
  expect(all).toContainEqual(
    expect.objectContaining({
      redirectedTo: 'https://b.example/',
      response: expect.objectContaining({ body: '{"secret":"value"}' }),
    })
  )
  expect(JSON.stringify(stepsOf(error.logId))).not.toContain('b.example')

  const failed = Object.assign(new Error('Failed query, params: private key'), {
    ...{ query: 'insert', params: ['private key'], cause: new Error('The disk is full') },
  })
  all.length = 0
  intercept = () => Promise.reject(failed)
  await failureOf(createWallet().receiveRequest(parties.createOffer()))
  expect(JSON.stringify(all)).toContain('A query of the database failed')
  expect(JSON.stringify(all.at(-1))).toContain('The disk is full')
  expect(JSON.stringify(all.filter(({ type }) => type === 'exchange'))).not.toContain('private key')
})
