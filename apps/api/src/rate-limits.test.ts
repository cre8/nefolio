import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createRateLimiter, createRateLimits } from './rate-limits.ts'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

test('allows a burst, and then as many as come back over time', () => {
  const limit = createRateLimiter({ burst: 3, perMinute: 6 })
  expect([limit('a'), limit('a'), limit('a')]).toEqual([undefined, undefined, undefined])
  expect(limit('a')).toBe(10)
  expect(limit('b')).toBeUndefined()

  vi.advanceTimersByTime(4000)
  // Asking too early doesn't make it longer
  expect(limit('a')).toBe(6)
  vi.advanceTimersByTime(6000)
  expect(limit('a')).toBeUndefined()
  expect(limit('a')).toBe(10)

  vi.advanceTimersByTime(60 * 60 * 1000)
  expect([1, 2, 3, 4].map(() => limit('a') === undefined)).toEqual([true, true, true, false])
})

test('forgets the least recently used key when there are too many', () => {
  const limit = createRateLimiter({ burst: 1, perMinute: 1 }, 2)
  limit('a')
  limit('b')
  expect(limit('a')).toBe(60)
  limit('c')
  expect(limit('a')).toBe(60)
  expect(limit('b')).toBeUndefined()
})

test('ten clients that poll as often as they can stay below the limits', () => {
  const limits = createRateLimits()
  for (let second = 0; second < 30 * 60; second++) {
    for (let client = 0; client < 10; client++) {
      // `nextCheckIn` waits for at least 2 seconds
      if (second % 2 === 0) expect(limits.api('alice')).toBeUndefined()
      if (second % 60 === client) {
        expect(limits.api('alice')).toBeUndefined()
        expect(limits.background('alice')).toBeUndefined()
      }
    }
    vi.advanceTimersByTime(1000)
  }
})
