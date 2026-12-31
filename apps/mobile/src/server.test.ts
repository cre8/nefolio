import { beforeEach, expect, test, vi } from 'vitest'

const native = vi.hoisted(() => ({ storage: new Map<string, string>(), reload: vi.fn() }))
vi.mock('react-native', () => ({ Platform: { OS: 'android' } }))
vi.mock('expo', () => ({ reloadAppAsync: native.reload }))
vi.mock('expo-linking', () => ({}))
vi.mock('expo-secure-store', () => ({
  getItem: (key: string) => native.storage.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => void native.storage.set(key, value),
  deleteItemAsync: async (key: string) => void native.storage.delete(key),
}))

const PUBLISHED = 'https://nefolio.eudi-wallet.dev'
const OWN = 'https://wallet.example:8443'
const apps = [{ target: { package_name: 'dev.eudiwallet.nefolio' } }]
let answers: Record<string, unknown>

/** As after a start of the app. */
const start = () => {
  vi.resetModules()
  return import('./server.ts')
}

beforeEach(() => {
  native.storage.clear()
  native.reload.mockReset()
  answers = { '/api/health': { status: 'ok' }, '/.well-known/assetlinks.json': apps }
  vi.stubGlobal('fetch', async (url: string) => {
    const answer = answers[new URL(url).pathname]
    if (answer instanceof Error) throw answer
    return typeof answer === 'string' ? new Response(answer) : Response.json(answer)
  })
})

test('uses another server from the next start on, with a session of its own', async () => {
  const before = await start()
  expect(before).toMatchObject({ WALLET_URL: PUBLISHED, STORAGE_PREFIX: 'wallet' })
  await before.changeServer(OWN)
  expect(native.reload).toHaveBeenCalledOnce()

  const after = await start()
  expect(after).toMatchObject({ WALLET_URL: OWN, STORAGE_PREFIX: 'wallet-wallet.example_8443' })
  // Also when it can't be reached any more
  answers = {}
  await after.changeServer(PUBLISHED)
  expect(native.reload).toHaveBeenCalledTimes(2)
  expect(await start()).toMatchObject({ WALLET_URL: PUBLISHED, STORAGE_PREFIX: 'wallet' })
})

test('keeps the server when the other one has no wallet for this app', async () => {
  const { changeServer } = await start()
  const refused = async (change: Record<string, unknown>, message: string) => {
    const before = answers
    answers = { ...answers, ...change }
    await expect(changeServer(OWN)).rejects.toThrow(message)
    answers = before
  }
  await refused({ '/api/health': new TypeError('Network request failed') }, 'could not be reached')
  await refused({ '/api/health': '<html>' }, 'no Nefolio wallet')
  await refused({ '/api/health': null }, 'no Nefolio wallet')
  await refused({ '/api/health': { status: 'unavailable' } }, 'not available')
  await refused({ '/.well-known/assetlinks.json': [] }, 'does not accept the Android app')
  await refused({ '/.well-known/assetlinks.json': [null, {}] }, 'does not accept the Android app')
  expect(native.storage.size).toBe(0)
  expect(native.reload).not.toHaveBeenCalled()
})

test('reads the address that the user types', async () => {
  const { parseServer } = await start()
  expect(parseServer(' wallet.example ')).toBe('https://wallet.example')
  expect(parseServer('Wallet.example:8443')).toBe(OWN)
  expect(parseServer('https://wallet.example/get?a=b')).toBe('https://wallet.example')
  expect(() => parseServer('http://wallet.example')).toThrow('https')
  expect(() => parseServer('not a server')).toThrow('not the address')
})

test('reads the link from the page of a server that Android does not open in the app', async () => {
  native.storage.set('server', OWN)
  await start()
  const { readLink } = await import('./links.ts')
  const response = { type: 'authorization-response', url: `${OWN}/callback?code=a%2Bb&state=c` }
  expect(readLink('nefolio://callback?code=a%2Bb&state=c')).toEqual(response)
  expect(readLink(response.url)).toEqual(response)
  // Of the server that the app was built for, and what only opens the app
  expect(readLink(`${PUBLISHED}/callback?code=a`)).toBeUndefined()
  expect(readLink('nefolio://')).toBeUndefined()
  expect(readLink('nefolio://other?code=a')).toBeUndefined()
})
