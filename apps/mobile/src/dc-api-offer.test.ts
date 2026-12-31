import { expect, test } from 'vitest'
import { readOffer } from './dc-api-offer.ts'

const origin = 'https://bank.example'
const offer = { protocol: 'openid4vci-v1', data: { credential_issuer: 'https://issuer.example' } }
const read = (requests: unknown, website: string | null = origin) =>
  readOffer(JSON.stringify({ origin: website, request: { requests } }))

test('takes the offer, with the website that Android reports', () => {
  expect(read([{ protocol: 'other', data: {} }, offer])).toEqual({ ...offer, origin })
  // A website can't say that it is another one
  expect(read([{ ...offer, origin: 'https://other.example' }])).toEqual({ ...offer, origin })
})

test('refuses apps, and what is not an offer', () => {
  expect(() => read([offer], null)).toThrow('from an app')
  expect(() => readOffer(null)).toThrow('could not be read')
  for (const requests of [undefined, [], [null], 'openid4vci-v1', [{ protocol: 'openid4vci-v2', data: {} }]]) {
    expect(() => read(requests)).toThrow('does not support')
  }
  expect(() => read([{ protocol: 'openid4vci-v1', data: 'offer' }])).toThrow('does not support')
  expect(() => read([{ protocol: 'openid4vci-v1' }])).toThrow('does not support')
})
