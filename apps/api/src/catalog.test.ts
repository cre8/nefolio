import { createTestParties } from '@wallet/test-parties'
import { beforeEach, expect, test, vi } from 'vitest'
import { createApp } from './app.ts'
import type { Auth } from './auth.ts'
import { type CatalogView, parseCatalogs } from './catalog.ts'
import { openDatabase } from './db.ts'
import { user } from './schema.ts'

const ISSUER = 'https://parties.example/issuer'
const CATALOG = 'https://catalog.example/catalog.json'

let parties: Awaited<ReturnType<typeof createTestParties>>
let catalog: unknown
let requested: string[]
let app: ReturnType<typeof createApp>

beforeEach(async () => {
  parties = await createTestParties({
    baseUrl: 'https://parties.example',
    trustedWalletProviders: async () => [await (await app.request('/api/wallet-provider/certificate.pem')).text()],
  })
  catalog = { name: 'Mine', credentials: [{ issuer: ISSUER, configurationId: 'pid' }] }
  requested = []
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

async function start(catalogs = parseCatalogs(CATALOG)) {
  const db = await openDatabase(':memory:')
  const now = new Date()
  await db
    .insert(user)
    .values({ id: 'alice', name: 'alice', email: 'alice@wallet.invalid', createdAt: now, updatedAt: now })
  app = createApp({
    ...{ db, webUrl: 'https://wallet.example', trustLists: [], catalogs },
    auth: {
      api: {
        getSession: async ({ headers }: { headers: Headers }) =>
          headers.get('x-user') ? { user: { id: 'alice', name: 'alice' }, session: { id: '1' } } : null,
      },
    } as unknown as Auth,
    fetch: async (url, init) => {
      requested.push(String(url))
      if (String(url) === CATALOG) return Response.json(catalog)
      if (!String(url).startsWith('https://parties.example/')) throw new TypeError('fetch failed')
      return parties.app.fetch(new Request(String(url), init as RequestInit))
    },
  })
  const request = (path: string, body?: unknown) =>
    app.request(path, {
      headers: { 'x-user': 'alice', 'Content-Type': 'application/json' },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    })
  const list = async () => (await (await request('/api/catalogs')).json()) as CatalogView[]
  return { request, list }
}

test('reads the setting', () => {
  expect(parseCatalogs('')).toMatchObject([{ name: 'EUDI playground' }])
  expect(parseCatalogs('none')).toEqual([])
  expect(parseCatalogs(' https://a.example/1  https://a.example/2 ')).toHaveLength(2)
  expect(() => parseCatalogs('https://a.example, b')).toThrow('not a URL')
})

test('needs a session', async () => {
  await start()
  expect((await app.request('/api/catalogs')).status).toBe(401)
  expect((await app.request('/api/catalogs/image?url=x')).status).toBe(401)
})

test('lists credentials as their issuer describes them, and receives the one that was picked', async () => {
  parties.settings.otherAuthorizationServer = true
  catalog = { name: 'Mine', credentials: [{ issuer: ISSUER, configurationId: 'pid', authorizationServer: ISSUER }] }
  const { request, list } = await start()
  const [found] = await list()
  expect(found).toMatchObject({ name: 'Mine', unavailable: [] })
  const [credential] = found?.credentials ?? []
  if (!credential) throw new Error('The catalog is empty')
  expect(credential).toMatchObject({ name: 'Test PID', issuer: { identifier: ISSUER, trust: { trusted: false } } })

  // Like `issuerOffer` of `@wallet/client`
  const link = {
    credential_issuer: credential.issuer.identifier,
    credential_configuration_ids: [credential.configurationId],
    grants: { authorization_code: { authorization_server: credential.authorizationServer } },
  }
  const input = `openid-credential-offer://?credential_offer=${encodeURIComponent(JSON.stringify(link))}`
  const offer = await (await request('/api/requests', { input })).json()
  expect(offer).toMatchObject({ type: 'offer', signIn: { host: 'parties.example' } })
  const { url } = await (await request(`/api/requests/${offer.id}/approve`, {})).json()
  const received = await request('/api/authorization-responses', { url: await parties.signIn(url) })
  expect(await received.json()).toMatchObject({ credentials: [{ name: 'Test PID' }] })
})

test('says what is not available, without losing the rest', async () => {
  parties.settings.unknownFormat = true
  const credentials = [
    { issuer: ISSUER, configurationId: 'pid-unknown' },
    { issuer: ISSUER, configurationId: 'gone' },
    { issuer: 'https://down.example', configurationId: 'other' },
    { issuer: ISSUER, configurationId: 'pid' },
  ]
  catalog = { name: 'Mine', credentials }
  const [found] = await (await start()).list()
  expect(found?.credentials.map(({ configurationId }) => configurationId)).toEqual(['pid'])
  expect(found?.unavailable).toMatchObject([
    { name: 'Test PID (unknown)', reason: expect.any(String) },
    { name: 'gone', reason: 'The issuer does not have this credential' },
    { name: 'other', reason: expect.stringContaining('No issuer was found') },
  ])
})

test('does not offer a credential when the user can not sign in at its authorization server', async () => {
  parties.settings.otherAuthorizationServer = true
  const servers = ['https://parties.example/gone', 'https://parties.example/other', ISSUER, undefined]
  const credentials = servers.map((authorizationServer) => ({
    issuer: ISSUER,
    configurationId: 'pid',
    authorizationServer,
  }))
  catalog = { name: 'Mine', credentials }
  const [found] = await (await start()).list()
  expect(found?.credentials.map(({ authorizationServer }) => authorizationServer)).toEqual([ISSUER, undefined])
  const reason = expect.stringContaining('authorization server')
  expect(found?.unavailable).toEqual([
    { name: 'Test PID', reason },
    { name: 'Test PID', reason },
  ])
})

test('says when a catalog is broken, and tries it again', async () => {
  // A link with a query could be an offer, and those are not for a catalog
  catalog = { name: 'Mine', credentials: [{ issuer: `${ISSUER}?credential_offer=x`, configurationId: 'pid' }] }
  const { list } = await start()
  expect(await list()).toMatchObject([{ name: 'catalog.example', credentials: [], error: expect.any(String) }])
  catalog = { name: 'Mine', credentials: [] }
  expect(await list()).toEqual([{ name: 'Mine', credentials: [], unavailable: [] }])
})

test('asks the issuer once, and only loads images of the catalog', async () => {
  const { request, list } = await start()
  const [found] = await list()
  await list()
  expect(requested.filter((url) => url === CATALOG)).toHaveLength(1)
  expect(requested.filter((url) => url.includes('openid-credential-issuer'))).toHaveLength(1)

  const image = (url: string) => request(`/api/catalogs/image?${new URLSearchParams({ url })}`)
  const response = await image(found?.credentials[0]?.display?.[0]?.logo ?? '')
  expect(response.headers.get('content-type')).toBe('image/png')
  expect((await image('https://parties.example/registrar/status-list')).status).toBe(404)
  expect(requested).not.toContain('https://parties.example/registrar/status-list')
})
