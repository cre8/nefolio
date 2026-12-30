import { afterEach, expect, test, vi } from 'vitest'
import { findNewerBuild } from './update.js'

const release = (tag_name: string) => vi.fn(async () => Response.json({ tag_name }))
afterEach(() => vi.unstubAllGlobals())

test.each([
  ['1.0.0.18', 'build-19', 19],
  // As text, 9 would be higher than 10
  ['1.0.0.9', 'build-10', 10],
  ['1.0.0.19', 'build-19', undefined],
  ['1.0.0.20', 'build-19', undefined],
  ['1.0.0.18', 'v2.0.0', undefined],
])('version %s with the latest release %s', async (version, tag, newer) => {
  vi.stubGlobal('fetch', release(tag))
  expect(await findNewerBuild(version)).toBe(newer)
})

test('does not ask for a version without a build number', async () => {
  const fetch = release('build-19')
  vi.stubGlobal('fetch', fetch)
  expect(await findNewerBuild('1.0.0')).toBeUndefined()
  expect(fetch).not.toHaveBeenCalled()
})

test('stays silent when the check fails', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ message: 'API rate limit exceeded' }, { status: 403 }))
  expect(await findNewerBuild('1.0.0.18')).toBeUndefined()
  vi.stubGlobal('fetch', async () => {
    throw new TypeError('Failed to fetch')
  })
  expect(await findNewerBuild('1.0.0.18')).toBeUndefined()
})
