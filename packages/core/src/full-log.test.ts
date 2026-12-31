import { base64url } from '@owf/identity-common'
import { expect, test } from 'vitest'
import { captureHeaders, createFullLog, decodeFullLog } from './full-log.ts'
import type { LogStep } from './protocol-log.ts'

const encode = (value: unknown) => base64url.encode(new TextEncoder().encode(JSON.stringify(value)))
const exchange = (body: string, headers: Record<string, string> = {}): LogStep => ({
  ...{ type: 'exchange', at: 1, duration: 1, method: 'POST', url: 'https://a.example/?a=1&a=2' },
  request: { headers, body },
})
const decodeBody = (body: string, headers?: Record<string, string>, plaintexts: [string, string][] = []) => {
  const log = createFullLog([exchange(body, headers)], new Map(plaintexts))
  const [step] = log ? decodeFullLog(log) : []
  return step?.type === 'exchange' ? { ...step.request, query: step.query } : undefined
}

test('decodes what is in a form, a token and an encrypted message', () => {
  const jwt = `${encode({ typ: 'x', alg: 'ES256' })}.${encode({ name: 'Erika' })}.c2ln`
  const decodedJwt = { $type: 'JWT', header: { typ: 'x' }, payload: { name: 'Erika' }, signature: 'c2ln' }
  const form = { 'content-type': 'application/x-www-form-urlencoded' }
  expect(
    decodeBody(`jwt=${jwt}&n=1&n=2&details=${encodeURIComponent('[{"a":1}]')}`, { ...form, dpop: jwt })
  ).toMatchObject({
    query: { a: ['1', '2'] },
    body: expect.stringContaining(jwt),
    decoded: { headers: { dpop: decodedJwt }, body: { jwt: decodedJwt, n: ['1', '2'], details: [{ a: 1 }] } },
  })
  const jwe = `${encode({ enc: 'A256GCM' })}..aXY.${'c'.repeat(50)}.dGFn`
  expect(decodeBody(jwe)).toMatchObject({ decoded: { body: { content: expect.stringContaining('not decrypted') } } })
  expect(decodeBody(jwe, {}, [[jwe, JSON.stringify({ jwt })]])).toMatchObject({
    decoded: { body: { $type: 'JWE', header: { enc: 'A256GCM' }, content: { jwt: decodedJwt } } },
  })
})

test('has what was decrypted also as it was, and finds it after the encrypted text was cut', () => {
  const plaintext = JSON.stringify({ name: 'Erika', picture: 'p'.repeat(300_000) })
  const jwe = `${encode({ enc: 'A256GCM' })}..aXY.${'c'.repeat(600_000)}.${'d'.repeat(22)}`
  const decoded = decodeBody(jwe, {}, [[jwe, plaintext]])
  expect(decoded?.body).toContain('[cut, it has')
  expect(decoded).toMatchObject({ decoded: { body: { $type: 'JWE', content: { name: 'Erika' }, plaintext } } })
})

test('does not grow without an end when a party repeats what is encrypted', () => {
  const jweOf = (name: string) => `${encode({ enc: 'A256GCM' })}..aXY.${name.repeat(40)}.${'d'.repeat(22)}`
  const many = (text: string) => JSON.stringify(Array.from({ length: 1500 }, () => text))
  const [a, b, c] = [jweOf('a'), jweOf('b'), jweOf('c')]
  const plaintexts: [string, string][] = [
    [a, 'x'.repeat(100_000)],
    [b, many(a)],
    [c, many(b)],
  ]
  const decoded = JSON.stringify(decodeBody(c, {}, plaintexts))
  expect(decoded.length).toBeLessThan(40_000_000)
  expect(decoded).toContain('not decoded, as there is too much')
  // Only its end is not enough
  expect(decodeBody(JSON.stringify([a.slice(-32)]), {}, plaintexts)?.decoded).toEqual({ body: [a.slice(-32)] })
})

test('leaves what only looks encoded as it is', () => {
  for (const body of ['', 'text', '{"a":', 'eyJ.a.b', `eyJ${'x'.repeat(80)}`, `o${'a'.repeat(100)}`, '<html>'])
    expect(decodeBody(body)).toEqual({ headers: {}, body, query: { a: ['1', '2'] } })
})

test('can read what is nested without an end', () => {
  const depth = 100_000
  expect(JSON.stringify(decodeBody(`${'['.repeat(depth)}${']'.repeat(depth)}`))).toBeDefined()
  let nested = '1'
  for (let level = 0; level < 12; level++) nested = JSON.stringify([nested])
  expect(decodeBody(nested)?.decoded).toBeDefined()
  expect(decodeBody('{"__proto__":{"a":1}}')?.decoded).toBeDefined()
})

test('cuts the largest texts, so that it fits into a row', () => {
  const size = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length
  const steps = [exchange('short'), ...Array.from({ length: 8 }, () => exchange('ü'.repeat(400_000)))]
  const log = createFullLog(steps, new Map())
  expect(size(log)).toBeLessThanOrEqual(800_000)
  expect(log?.steps[0]).toEqual(steps[0])
  expect(JSON.stringify(log?.steps[1])).toContain('it has 400000 characters')
})

test('keeps each cookie', () => {
  const headers = new Headers({ a: '1' })
  headers.append('set-cookie', 'b=1; Expires=Wed, 1 Jan 2030')
  headers.append('set-cookie', 'c=2')
  expect(captureHeaders(headers)).toEqual({ a: '1', 'set-cookie': ['b=1; Expires=Wed, 1 Jan 2030', 'c=2'] })
})
