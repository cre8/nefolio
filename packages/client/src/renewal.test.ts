import type { CredentialView } from '@wallet/core'
import { expect, test } from 'vitest'
import { takeDueForRenewal } from './renewal.ts'

const HOUR_MS = 60 * 60 * 1000
const now = Date.now()
const credential = (id: string, changes: Partial<CredentialView>) =>
  ({ id, renewable: true, unusedCopies: 1, createdAt: now - HOUR_MS, ...changes }) as CredentialView
const due = (...credentials: CredentialView[]) => takeDueForRenewal(credentials, now).map(({ id }) => id)

test('takes those that expired or have no unused copies, once', () => {
  const credentials = [
    credential('fine', { validUntil: now + HOUR_MS }),
    credential('used up', { unusedCopies: 0 }),
    credential('expired', { validUntil: now - 1 }),
    credential('not renewable', { renewable: false, unusedCopies: 0 }),
    credential('just issued, and already expired', { validUntil: now - 1, createdAt: now }),
  ]
  expect(due(...credentials)).toEqual(['used up', 'expired'])
  expect(due(...credentials)).toEqual([])
  expect(due(credential('used up', { unusedCopies: 0, renewedAt: now - 1 }))).toEqual(['used up'])
})
