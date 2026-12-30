import type { IssuerView } from '@wallet/core'
import { expect, test } from 'vitest'
import { issuerOffer } from './issuer.ts'

test('makes an offer without grants', () => {
  const view = { issuer: { identifier: 'https://issuer.example/a b?c' } } as IssuerView
  const link = new URL(issuerOffer(view, 'pid & more'))
  expect(link.protocol).toBe('openid-credential-offer:')
  expect(JSON.parse(link.searchParams.get('credential_offer') ?? '')).toEqual({
    credential_issuer: 'https://issuer.example/a b?c',
    credential_configuration_ids: ['pid & more'],
  })
})
