import { expect, test } from 'vitest'
import { isMistake, scrubBreadcrumb, scrubEvent, scrubSpan, scrubText } from './index.ts'

const JWT = 'eyJhbGciOiJFUzI1NiJ9.eyJnaXZlbl9uYW1lIjoiRXJpa2EifQ.c2lnbmF0dXJlLXdpdGgtMTIz'

test.each([
  ['Failed query: insert into "credential" values (?, ?)\nparams: 1,Erika,\n{"a":1}', 'Erika'],
  ['Unexpected token \'E\', ..."_name": "Erika Muster" is not valid JSON', 'Erika'],
  ['Unexpected token \'E\', "Erika" is not valid JSON', 'Erika'],
  ['No activity for openid-credential-offer://?credential_offer=%7B%22pre-authorized_code%22', 'authorized'],
  ['GET https://wallet.example/callback?code=secret&state=abc failed', 'secret'],
  ['GET https://wallet.example/callback#code=secret failed', 'secret'],
  [`Invalid token ${JWT}`, 'eyJ'],
  ['No user erika@example.com', 'erika'],
  ['Cannot read claim "Erika Muster"', 'Erika'],
])('removes personal and secret values from %j', (text, secret) => {
  expect(scrubText(text)).not.toContain(secret)
  expect(scrubText(text)).toContain('[removed]')
})

test('keeps what helps to find a mistake', () => {
  for (const text of [
    "Cannot read properties of undefined (reading 'claims')",
    'Didn\'t find class "expo.modules.ExpoModulesPackageListImplementation" on path',
    'Failed query: insert into "deferred_credential" values (?)',
    'GET https://issuer.example/token failed with 500',
  ]) {
    expect(scrubText(text)).toBe(text)
  }
})

test('removes everything from a report that can have data of the user', () => {
  const event = scrubEvent({
    user: { ip_address: '192.0.2.1' },
    extra: { arguments: ['Erika'] },
    server_name: 'erikas-laptop',
    transaction: 'GET /callback?code=Erika',
    request: { method: 'GET', url: 'https://wallet.example/callback?code=Erika', cookies: 'Erika', data: 'Erika' },
    contexts: { device: { name: 'Phone of Erika', model: 'Pixel' }, state: { name: 'Erika' } },
    breadcrumbs: [{ category: 'console', message: 'Erika' }],
    exception: {
      values: [
        {
          value: 'params: Erika',
          stacktrace: { frames: [{ filename: 'https://wallet.example/?code=Erika', vars: { name: 'Erika' } }] },
        },
      ],
    },
  })
  expect(JSON.stringify(event)).not.toMatch(/erika|192\.0/i)
  expect(event.contexts).toEqual({ device: { model: 'Pixel' } })
  expect(event.request).toEqual({ method: 'GET', url: 'https://wallet.example/callback' })
})

test('keeps requests as breadcrumbs, but not where the user clicked or what was logged', () => {
  const data = { method: 'POST', status_code: 500, url: 'https://wallet.example/api/requests?x=Erika', body: 'Erika' }
  expect(scrubBreadcrumb({ category: 'fetch', message: 'Erika', data })?.data).toEqual({
    method: 'POST',
    status_code: 500,
    url: 'https://wallet.example/api/requests',
  })
  // The address of a browser is all that is needed to send to it
  const url = 'https://push.example/send/dQw4w9WgXcQ:APA91bHun4MxP5egoKMwt2KZFBaFUH-1RYqx'
  expect(scrubBreadcrumb({ category: 'http', data: { url } })?.data?.url).not.toContain('APA91b')
  expect(scrubBreadcrumb({ category: 'ui.click', message: 'button[aria-label="Erika"]' })).toBeNull()
})

test('tells mistakes in the code from what is only shown to the user', () => {
  expect(isMistake(new TypeError("Cannot read properties of undefined (reading 'claims')"))).toBe(true)
  for (const message of ['Failed to fetch', 'Network request failed', 'Load failed']) {
    expect(isMistake(new TypeError(message))).toBe(false)
  }
  expect(isMistake(new Error('Nothing was shared, as you did not confirm it with your passkey.'))).toBe(false)
})

test('removes the values from a trace, but keeps what was slow', () => {
  const attributes = {
    'url.full': 'https://issuer.example/offer?credential_offer=Erika',
    'url.query': 'name=Erika',
    'http.request.header.cookie': 'Erika',
    'db.query.parameter.0': 'Erika',
    'db.query.text': 'select * from "credential" where id = ?',
    'user_agent.original': 'Phone of Erika',
    'http.response.status_code': 200,
  }
  const kept = {
    'url.full': 'https://issuer.example/offer',
    'db.query.text': 'select * from "credential" where id = ?',
    'http.response.status_code': 200,
  }
  const name = 'GET /api/requests/01234567-89ab-cdef-0123-456789abcdef?x=Erika'
  // Version 11 of Sentry, and version 10
  expect(scrubSpan({ name, attributes: { ...attributes } })).toEqual({
    name: 'GET /api/requests/[removed]',
    attributes: kept,
  })
  expect(scrubSpan({ description: name, data: { ...attributes } })).toEqual({
    description: 'GET /api/requests/[removed]',
    data: kept,
  })
})

test('names the requests in a trace after their path, without ids', () => {
  const attributes = { 'url.path': '/api/credentials/01234567-89ab-cdef-0123-456789abcdef/renew' }
  expect(scrubSpan({ name: 'POST', attributes }).name).toBe('POST /api/credentials/[removed]/renew')
})
