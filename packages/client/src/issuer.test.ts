import type { IssuerView } from '@wallet/core'
import { expect, test } from 'vitest'
import { issuerOffer } from './issuer.ts'

const view = { issuer: { identifier: 'https://issuer.example/a b?c' } } as IssuerView

test('makes an offer without grants', () => {
  const link = new URL(issuerOffer(view, 'pid & more'))
  expect(link.protocol).toBe('openid-credential-offer:')
  expect(JSON.parse(link.searchParams.get('credential_offer') ?? '')).toEqual({
    credential_issuer: 'https://issuer.example/a b?c',
    credential_configuration_ids: ['pid & more'],
  })
})

test('names the server to sign in at, when a catalog does', () => {
  const link = new URL(issuerOffer({ ...view, authorizationServer: 'https://issuer.example/login' }, 'pid'))
  expect(JSON.parse(link.searchParams.get('credential_offer') ?? '').grants).toEqual({
    authorization_code: { authorization_server: 'https://issuer.example/login' },
  })
})
