import { createHash } from 'node:crypto'
import { createTestParties } from '@wallet/test-parties'
import { decodeProtectedHeader } from 'jose'
import { expect, test } from 'vitest'
import { openDatabase } from './db.ts'
import { createTrust, parseTrustLists } from './trust.ts'

const WRONG = `#sha256=${'0'.repeat(64)}`

test('reads who has to sign a trust list, and refuses a mistake in it', () => {
  const sources = [`https://a.example/list.jwt${WRONG}`, `access=https://a.example/root.pem${WRONG}`]
  expect(parseTrustLists(sources.join(' '))).toEqual(sources)
  expect(() => parseTrustLists('https://a.example/list.jwt#sha256=abc')).toThrow('Not a SHA-256 fingerprint')
  expect(() => parseTrustLists('https://a.example/list.jwt#sha255=abc')).toThrow('#sha256=<fingerprint>')
})

test('does not use a list from the database that was stored before its signer was configured', async () => {
  const db = await openDatabase(':memory:')
  const parties = await createTestParties({ baseUrl: 'https://parties.example' })
  const [url = ''] = parties.trustListUrls
  let signer = ''
  const statesOf = (source: string) =>
    createTrust({
      db,
      urls: [source],
      fetch: async (url) => {
        const jws = await (await parties.app.request(new URL(String(url)).pathname)).text()
        signer = (decodeProtectedHeader(jws).x5c as string[])[0] ?? ''
        return new Response(jws)
      },
    }).states()

  expect((await statesOf(url))[0]?.list).toBeDefined()
  expect(await statesOf(url + WRONG)).toMatchObject([{ list: undefined, error: expect.stringContaining('not signed') }])
  const fingerprint = createHash('sha256').update(Buffer.from(signer, 'base64')).digest('hex')
  expect((await statesOf(`${url}#sha256=${fingerprint}`))[0]?.list).toBeDefined()
})
