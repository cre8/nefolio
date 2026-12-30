import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { openDatabase } from './db.ts'
import { createDatabaseCheck, createHealthCheck } from './health.ts'

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

test('checks once for all that ask within a few seconds', async () => {
  let works = true
  const check = vi.fn(async () => {
    if (!works) throw new Error('down')
  })
  const isHealthy = createHealthCheck('database', check)
  expect(await Promise.all([isHealthy(), isHealthy()])).toEqual([true, true])
  works = false
  expect(await isHealthy()).toBe(true)
  expect(check).toHaveBeenCalledTimes(1)

  vi.advanceTimersByTime(5000)
  expect(await isHealthy()).toBe(false)
  works = true
  vi.advanceTimersByTime(5000)
  expect(await isHealthy()).toBe(true)
})

test('does not wait for long', async () => {
  const healthy = createHealthCheck('signer', () => new Promise(() => {}))()
  await vi.advanceTimersByTimeAsync(2000)
  expect(await healthy).toBe(false)
})

test('notices a database that can not be used', async () => {
  const db = await openDatabase(':memory:')
  const isHealthy = createDatabaseCheck(db)
  expect(await isHealthy()).toBe(true)
  db.$client.close()
  vi.advanceTimersByTime(5000)
  expect(await isHealthy()).toBe(false)
})
