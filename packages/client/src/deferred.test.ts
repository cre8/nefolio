import type { DeferredView } from '@wallet/core'
import { expect, test } from 'vitest'
import { hasNews, nextCheckTime } from './deferred.ts'

const now = Date.now()
const deferred = (id: string) => ({ id, nextCheckAt: now + 5 * 60 * 1000 }) as DeferredView

test('says whether the wallet has to stay open', () => {
  expect(nextCheckTime(deferred('a'), true, now)).toBe('The wallet keeps asking, also when it is closed.')
  expect(nextCheckTime(deferred('a'), false, now)).toMatch(/^The wallet will ask again .*, when it is open\.$/)
})

test('notices what the server or another device received first', () => {
  const both = { deferred: [deferred('a'), deferred('b')], changed: false }
  const one = { deferred: [deferred('b')], changed: false }
  expect(hasNews(both)).toBe(false)
  expect(hasNews(both, one)).toBe(false)
  expect(hasNews(one, both)).toBe(true)
  expect(hasNews({ ...one, changed: true }, one)).toBe(true)
})
