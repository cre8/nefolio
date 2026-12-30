import { expect, test } from 'vitest'
import { exitCode, knownReason } from './verdict.ts'

test('a known failure is only known with its own problem', () => {
  const known = { diploma: { problem: /has to sign in/, reason: 'It needs a login' } }
  expect(knownReason(known, 'diploma', ['Someone has to sign in at login.example'])).toBe('It needs a login')
  expect(knownReason(known, 'diploma', ['The signature is wrong'])).toBeUndefined()
  expect(knownReason(known, 'pid', ['Someone has to sign in at login.example'])).toBeUndefined()
})

test('a known failure does not hide another problem, or one that the wallet caused', () => {
  const known = { revoked: { problem: /status revoked.*accepted/s, reason: 'It was cached' } }
  expect(knownReason(known, 'revoked', ['accepted'], 'status revoked')).toBe('It was cached')
  expect(knownReason(known, 'revoked', ['accepted'], 'status valid')).toBeUndefined()
  expect(knownReason(known, 'revoked', ['accepted', 'The signature is wrong'], 'status revoked')).toBeUndefined()
  expect(knownReason(known, 'revoked', [], 'status revoked')).toBeUndefined()
})

test('fails when a test failed, or when nothing was tested', () => {
  expect(exitCode(['passed', 'known', 'skipped'])).toBe(0)
  for (const verdict of ['failed', 'crashed', 'unfinished']) expect(exitCode(['passed', verdict])).toBe(1)
  expect(exitCode([])).toBe(1)
  expect(exitCode(['known', 'skipped'])).toBe(1)
})
