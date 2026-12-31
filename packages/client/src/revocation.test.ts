import { expect, test } from 'vitest'
import { isWalletRevoked, revokedSince } from './revocation.ts'
import { unwrap } from './unwrap.ts'

test('says since when a wallet is revoked', () => {
  expect(revokedSince(new Date(2026, 11, 31, 9, 5).getTime())).toBe('Revoked on 31 December 2026 at 09:05')
})

test('notices that the server refused something because the wallet is revoked', async () => {
  const refused = (error: string) =>
    unwrap(Promise.resolve({ ok: false, status: 403, json: async () => ({ error, message: 'No' }) })).catch(
      (error) => error
    )
  expect(isWalletRevoked(await refused('wallet_revoked'))).toBe(true)
  expect(isWalletRevoked(await refused('not_confirmed'))).toBe(false)
  expect(isWalletRevoked(undefined)).toBe(false)
})
