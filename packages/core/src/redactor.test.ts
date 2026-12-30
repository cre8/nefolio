import { expect, test } from 'vitest'
import { body, createRedactor, describeHeaders } from './protocol-fields.ts'
import { fit, looksRandom, party, text, url } from './redactor.ts'

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
const jwtOf = (typ: string, payload: object) => `${encode({ alg: 'ES256', typ })}.${encode(payload)}.c2lnbmF0dXJl`
const redact = (value: object) => body(JSON.stringify(value), 'application/json', createRedactor())

test('tells names from tokens', () => {
  const names = [
    ...['urn:eudi:pid:de:1', 'org.iso.18013.5.1.mDL', 'eu.europa.ec.eudi.pid_mdoc_vc_sd_jwt', 'age_over_18'],
    ...['urn:ietf:params:oauth:client-assertion-type:jwt-client-attestation', 'A128CBC-HS256', 'ECDH-ES+A256KW'],
    ...['UniversityDegreeCredential', 'VerifiableCredentialSchema2024', 'iso_18045_moderate', 'PID_SD_JWT_VC_v1.5'],
  ]
  expect(names.filter(looksRandom)).toEqual([])
  const tokens = [
    ...['8xLOxBtZp8', 'dPq_3TaUlq_NSUzWxBb473tEPOUZD2gY', '3f2a9c1be77d4021', '123456789012'],
    ...['5b0c6c5e-1f3a-4f0c-9d56-0c1b2c3d4e5f', 'user/p-iJhGwfGLP_OSj97bm-cw'],
  ]
  expect(tokens.filter((token) => !looksRandom(token))).toEqual([])
})

test('hides the values of fields that are not known, and names that look like a token', () => {
  expect(
    redact({
      expires_in: 300,
      session: 'dPq_3TaUlq_NSUzWxBb473tEPOUZD2gY',
      vendor: { user: { email: 'erika@example.com', age: 42, tags: ['a', 'b'] } },
      dPq_3TaUlq_NSUzWxBb473tEPOUZD2gY: 'x',
      constructor: 'x',
    })
  ).toEqual({
    expires_in: 300,
    session: '[hidden]',
    vendor: { user: { email: '[hidden]', age: '[hidden]', tags: ['[hidden]'] } },
    '[hidden]': '[hidden]',
    constructor: '[hidden]',
  })
})

test('hides a token or a claim where a name is expected', () => {
  expect(redact({ token_type: 'dPq_3TaUlq_NSUzWxBb473tEPOUZD2gY', scope: { name: 'Erika' } })).toEqual({
    token_type: '[hidden]',
    scope: { name: '[hidden]' },
  })
  // A nonce that is a token of its own
  expect(redact({ c_nonce: jwtOf('nonce', { sub: 'Erika' }) })).toEqual({ c_nonce: '[hidden]' })
})

test('hides what it knows in texts and URLs too, also when that comes first', () => {
  const redactor = createRedactor()
  const token = 'correct-horse-battery'
  const messages = () => [
    text(`No access with ${token} for Mustermann in 4711`, redactor),
    url(`https://a.example/users/mustermann/x?code=abc&error=access_denied#top`, redactor),
    body(JSON.stringify({ access_token: token, tx_code: '4711' }), undefined, redactor),
    body(jwtOf('dc+sd-jwt', { family_name: 'Mustermann' }), undefined, redactor),
  ]
  messages()
  expect(messages().slice(0, 2)).toEqual([
    'No access with [hidden] for [hidden] in [hidden]',
    'https://a.example/users/[hidden]/x?code=[hidden]&error=access_denied',
  ])
})

test('hides secrets in texts by how they look', () => {
  const redactor = createRedactor()
  const token = 'dPq_3TaUlq_NSUzWxBb473tEPOUZD2gY'
  expect(text(`GET https://user:pass@a.example/t/${token}?x=1 failed`, redactor)).toBe(
    'GET https://a.example/t/[hidden]?x=[hidden] failed'
  )
  expect(text(`Mail erika@example.com about ${jwtOf('x', {})} or ${token}`, redactor)).toBe(
    'Mail [hidden] about [hidden] or [hidden]'
  )
  expect(text(`Unexpected token 'E', "Erika Muste"... is not valid JSON`, redactor)).not.toContain('Erika')
  expect(text('x '.repeat(5000), redactor)).toHaveLength(501)
})

test('keeps no signature, and no claim of a JWT that it does not know', () => {
  const payload = { iss: 'https://a.example', sub: 'erika', iat: 1, name: 'Erika' }
  expect(redact({ request: jwtOf('unknown', payload) })).toEqual({
    request: {
      $type: 'JWT',
      header: { alg: 'ES256', typ: 'unknown' },
      payload: { iss: 'https://a.example', sub: '[hidden]', iat: 1, name: '[hidden]' },
    },
  })
})

test('shows the names in an SD-JWT VC, but no values, salts or digests', () => {
  const disclosures = [encode(['salt-1', 'given_name', 'Erika']), encode(['salt-2', { street: 'Heidestr.' }])]
  const credential = `${jwtOf('dc+sd-jwt', { vct: 'urn:eudi:pid:1', _sd: ['digest'], age: { over_18: true } })}~${disclosures.join('~')}~`
  expect(redact({ credentials: [{ credential }] })).toEqual({
    credentials: [
      {
        credential: {
          $type: 'SD-JWT VC',
          header: { alg: 'ES256', typ: 'dc+sd-jwt' },
          payload: { vct: 'urn:eudi:pid:1', _sd: '[1 digests]', age: { over_18: '[hidden]' } },
          disclosures: [{ given_name: '[hidden]' }, { '…': { street: '[hidden]' } }],
        },
      },
    ],
  })
})

test('hides the values that a verifier asks for, and private keys', () => {
  const jwk = { kty: 'EC', crv: 'P-256', x: 'x', y: 'y', d: 'private' }
  expect(
    redact({
      dcql_query: { credentials: [{ id: 'pid', claims: [{ path: ['age', null], values: ['Mustermann'] }] }] },
      jwks: { keys: [jwk] },
    })
  ).toEqual({
    dcql_query: { credentials: [{ id: 'pid', claims: [{ path: ['age', null], values: ['[hidden]'] }] }] },
    jwks: { keys: [{ ...jwk, d: '[hidden]' }] },
  })
})

test('says only what it was when it is not a message', () => {
  const describe = (content: string, type?: string) => body(content, type, createRedactor())
  expect(describe('<p>Erika</p>', 'text/html; charset=utf-8')).toBe('[text/html, 12 characters]')
  expect(describe('Erika', 'Erika Mustermann')).toBe('[text, 5 characters]')
  expect(describe('{"given_name": "Erika"')).toBe('[hidden, not valid JSON]')
  expect(describe('code=abc&grant_type=x', 'application/x-www-form-urlencoded')).toEqual({
    code: '[hidden]',
    grant_type: 'x',
  })
})

test('leaves out headers that it does not know', () => {
  const headers = new Headers({
    Authorization: 'DPoP abc.def',
    Cookie: 'session=1',
    'X-Api-Key': 'key',
    'Set-Cookie': 'session=1',
    Location: 'https://wallet.example/callback?code=abc&state=def',
  })
  expect(describeHeaders(headers, createRedactor())).toEqual({
    authorization: 'DPoP [hidden]',
    location: 'https://wallet.example/callback?code=[hidden]&state=[hidden]',
  })
  expect(describeHeaders(new Headers({ Authorization: 'secret' }), createRedactor())).toEqual({
    authorization: '[hidden]',
  })
})

test('keeps how a party is called', () => {
  const nameOf = (value: string) => party(value, createRedactor())
  for (const name of ['x509_san_dns:a.example', 'https://a.example/tenant/', 'https://a.example', 'nefolio']) {
    expect(nameOf(name)).toBe(name)
  }
  expect(nameOf('redirect_uri:https://a.example/r/8xLOxBtZp8')).toBe('redirect_uri:https://a.example/r/[hidden]')
})

test('survives values that are nested without an end', () => {
  const nested = `${'{"a":'.repeat(3000)}1${'}'.repeat(3000)}`
  expect(JSON.stringify(body(nested, undefined, createRedactor())).length).toBeLessThan(200)
})

test('hides everything when a message is made to keep it busy', () => {
  const access_token = Array.from({ length: 2000 }, (_, index) => `not-a-token-${index}`)
  const error_uri = `https://a.example/${'ab/'.repeat(100_000)}`
  const redactor = createRedactor()
  for (let round = 0; round < 10; round++) body(JSON.stringify({ access_token, error_uri }), undefined, redactor)
  expect(text('The request failed', redactor)).toBe('[hidden]')
})

test('survives a URL in a parameter of a URL, without an end', () => {
  const nested = JSON.stringify({ error_uri: 'https://a.example?error_uri='.repeat(10_000) })
  expect(JSON.stringify(body(nested, undefined, createRedactor())).length).toBeLessThan(1000)
})

test('cuts the largest parts first', () => {
  const value = { small: 'x', large: Array(100).fill('y'.repeat(100)) }
  const fitted = fit(value, 1000)
  expect(JSON.stringify(fitted).length).toBeLessThan(5000)
  expect(fitted).toMatchObject({ small: 'x' })
  expect(fit(value, 100_000)).toBe(value)
})
