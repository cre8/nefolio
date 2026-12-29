import { createTestParties } from '@wallet/test-parties'
import { beforeEach, expect, test } from 'vitest'
import { describeClaims } from './history.ts'
import { createMemoryStores } from './memory.ts'
import { Wallet } from './wallet.ts'
import { webCrypto } from './webcrypto.ts'

let parties: Awaited<ReturnType<typeof createTestParties>>
let wallet: Wallet
let verifierRejects: boolean

beforeEach(async () => {
  verifierRejects = false
  parties = await createTestParties({ baseUrl: 'https://parties.example' })
  wallet = new Wallet({
    ...createMemoryStores(),
    crypto: webCrypto,
    redirectUri: 'https://wallet.example/callback',
    fetch: async (url, init) =>
      verifierRejects && init?.method === 'POST'
        ? Response.json({ message: 'No' }, { status: 400 })
        : parties.app.fetch(new Request(String(url), init as RequestInit)),
  })
})

const receive = async (options: Parameters<typeof parties.createOffer>[0] = {}) =>
  wallet.approve((await wallet.receiveRequest(parties.createOffer(options))).id)
const request = () => wallet.receiveRequest(parties.createPresentationRequest().url)
const names = (claims?: { path: unknown[] }[]) => claims?.map(({ path }) => path.join('.'))

test('has what was received, shared and deleted, but no shared values', async () => {
  await receive()
  await wallet.approve((await request()).id)
  await wallet.deleteCredential((await wallet.listCredentials())[0]?.id ?? '')

  const history = await wallet.listHistory()
  expect(history.map(({ type, status }) => [type, status]).sort()).toEqual([
    ['deletion', 'completed'],
    ['issuance', 'completed'],
    ['presentation', 'completed'],
  ])
  const shared = history.find(({ type }) => type === 'presentation')
  expect(shared).toMatchObject({ party: { name: 'Test Verifier' }, credentials: [{ name: 'Test PID' }] })
  expect(names(shared?.credentials[0]?.claims)?.sort()).toEqual(['birthdate', 'given_name'])
  expect(JSON.stringify(history)).not.toMatch(/Erika|1984/)
})

test('has what was declined', async () => {
  await wallet.decline((await wallet.receiveRequest(parties.createOffer())).id)
  expect(await wallet.listHistory()).toMatchObject([{ type: 'issuance', status: 'declined' }])
  await wallet.decline((await request()).id)
  expect(await wallet.listHistory()).toHaveLength(2)
})

test('replaces a failure when trying again works', async () => {
  const offer = await wallet.receiveRequest(parties.createOffer({ txCode: '1234' }))
  await expect(wallet.approve(offer.id, { txCode: '0000' })).rejects.toThrow()
  expect(await wallet.listHistory()).toMatchObject([{ status: 'failed', reason: expect.stringContaining('the code') }])
  await wallet.approve(offer.id, { txCode: '1234' })
  expect(await wallet.listHistory()).toMatchObject([{ id: offer.id, status: 'completed' }])
})

test('has a presentation that the verifier rejected, but not one that was never sent', async () => {
  await receive()
  const { id } = await request()
  await expect(wallet.approve(id, { choices: [7] })).rejects.toThrow()
  expect(await wallet.listHistory()).toHaveLength(1)

  verifierRejects = true
  await expect(wallet.approve(id)).rejects.toThrow()
  expect(await wallet.listHistory()).toContainEqual(
    expect.objectContaining({ id, status: 'failed', reason: expect.stringContaining('status 400: No') })
  )
})

test('has one entry for an issuance where the user signs in, and one more when it needs a presentation', async () => {
  const signIn = await receive({ grant: 'authorization_code' })
  if (signIn.type !== 'authorization') throw new Error('The user does not have to sign in')
  expect(await wallet.listHistory()).toEqual([])
  await wallet.completeAuthorization(await parties.signIn(signIn.url))
  expect(await wallet.listHistory()).toMatchObject([{ type: 'issuance', status: 'completed' }])

  parties.settings.presentationDuringIssuance = true
  for (const [action, count] of [
    ['decline', 2],
    ['approve', 4],
  ] as const) {
    const result = await receive({ grant: 'authorization_code', configurationId: 'pid-mdoc' })
    if (result.type !== 'presentation_required') throw new Error('The issuer does not ask for a presentation')
    await wallet[action](result.request.id)
    expect(await wallet.listHistory()).toHaveLength(count)
  }
})

test('describes nested claims with the names of the issuer', () => {
  const labels = [{ path: ['address', 'country'], names: [{ name: 'Land' }] }]
  expect(describeClaims({ address: { country: 'DE' }, nationalities: ['DE'] }, labels)).toEqual([
    { path: ['address'], names: [] },
    { path: ['address', 'country'], names: [{ name: 'Land' }] },
    { path: ['nationalities'], names: [] },
  ])
})
