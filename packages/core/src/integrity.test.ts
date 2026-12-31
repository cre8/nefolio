import { createHash } from 'node:crypto'
import { expect, test } from 'vitest'
import { checkIntegrity } from './integrity.ts'
import { webCrypto } from './webcrypto.ts'

const bytes = new TextEncoder().encode('{"vct":"https://a.example"}')
const hash = (algorithm: string, data: Uint8Array = bytes) =>
  `${algorithm}-${createHash(algorithm).update(data).digest('base64')}`
const wrong = (algorithm: string) => hash(algorithm, new Uint8Array([1]))
const check = (integrity: unknown) => checkIntegrity(bytes, integrity, webCrypto)

test('checks each algorithm', async () => {
  for (const algorithm of ['sha256', 'sha384', 'sha512']) {
    expect(await check(hash(algorithm))).toBe(true)
    expect(await check(wrong(algorithm))).toBe(false)
  }
})

test('one of the strongest hashes has to match', async () => {
  expect(await check(`${wrong('sha512')}  ${hash('sha512')}?option`)).toBe(true)
  expect(await check(`${wrong('sha256')} ${hash('sha384')}`)).toBe(true)
  expect(await check(`${hash('sha256')} ${wrong('sha384')}`)).toBe(false)
})

test('refuses what it can not check', async () => {
  for (const integrity of ['', 'sha256-', 'md5-abc', hash('sha256').toUpperCase(), 42, null, {}]) {
    expect(await check(integrity)).toBe(false)
  }
})
