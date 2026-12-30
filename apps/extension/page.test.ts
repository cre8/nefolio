import { afterEach, expect, test, vi } from 'vitest'

const OFFER = { protocol: 'openid4vci-v1', data: { credential_issuer: 'https://issuer.example' } }
const REQUEST = { protocol: 'openid4vp-v1-unsigned', data: { nonce: '1' } }

type Message = { to: string; type: string; callId: string; protocol: string; hasNative: boolean }

/** Runs `page.js` in a page. `native` are the protocols that the browser supports itself, if it has the API. */
async function openPage(native?: string[]) {
  const listeners: ((event: object) => void)[] = []
  const sent: Message[] = []
  class CredentialsContainer {
    async get(_options?: object) {
      return 'native get'
    }
    async create(_options?: object) {
      return 'native create'
    }
  }
  const window: Record<string, unknown> = {
    CredentialsContainer,
    DOMException,
    location: { origin: 'https://shop.example' },
    addEventListener: (_type: string, listener: (event: object) => void) => listeners.push(listener),
    postMessage: (message: Message) => sent.push(message),
  }
  if (native) window.DigitalCredential = { userAgentAllowsProtocol: (name: string) => native.includes(name) }
  vi.stubGlobal('window', window)
  vi.resetModules()
  await import('./page.js')
  const allows = (protocol: string) =>
    (window.DigitalCredential as { userAgentAllowsProtocol: (name: string) => boolean }).userAgentAllowsProtocol(
      protocol
    )
  const reply = (message: object) => {
    const data = { to: 'nefolio-page', callId: sent.at(-1)?.callId, ...message }
    for (const listener of listeners) listener({ source: window, data })
  }
  return { credentials: new CredentialsContainer(), sent, reply, allows }
}
afterEach(() => vi.unstubAllGlobals())

const digital = (...requests: object[]) => ({ digital: { requests } })

test('passes an offer to the wallet, and returns its response', async () => {
  const { credentials, sent, reply, allows } = await openPage()
  expect(allows('openid4vci-v1')).toBe(true)
  const result = credentials.create(digital({ protocol: 'other', data: {} }, OFFER))
  expect(sent).toMatchObject([{ type: 'dc-api', ...OFFER, hasNative: false }])
  reply({ response: { protocol: OFFER.protocol, data: {} } })
  expect(await result).toMatchObject({ type: 'digital', protocol: OFFER.protocol, data: {} })
})

test('fails when the user does not add the credential', async () => {
  const { credentials, reply } = await openPage()
  const result = credentials.create(digital(OFFER))
  reply({})
  await expect(result).rejects.toMatchObject({ name: 'NotAllowedError' })
})

test('leaves passkeys and the wrong kind of request to the browser', async () => {
  const { credentials, sent } = await openPage()
  expect(await credentials.create({ publicKey: {} })).toBe('native create')
  expect(await credentials.create(digital(REQUEST))).toBe('native create')
  expect(await credentials.get(digital(OFFER))).toBe('native get')
  expect(sent).toEqual([])
})

test('only lets the user choose the browser for what it supports', async () => {
  const { credentials, sent, reply, allows } = await openPage([REQUEST.protocol, 'something-else'])
  expect(['openid4vci-v1', 'something-else', 'unknown'].map(allows)).toEqual([true, true, false])
  void credentials.create(digital(OFFER)).catch(() => undefined)
  void credentials.get(digital(REQUEST)).catch(() => undefined)
  expect(sent).toMatchObject([{ hasNative: false }, { hasNative: true }])
  reply({ native: true })

  const newer = await openPage([OFFER.protocol])
  const result = newer.credentials.create(digital(OFFER))
  expect(newer.sent).toMatchObject([{ hasNative: true }])
  newer.reply({ native: true })
  expect(await result).toBe('native create')
})
