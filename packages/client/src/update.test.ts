import { afterEach, expect, test, vi } from 'vitest'
import { findNewerBuild } from './update.ts'

const release = (tag_name: string) => vi.fn(async () => Response.json({ tag_name }))
afterEach(() => vi.unstubAllGlobals())

test.each([
  [18, 'build-19', 19],
  // As text, 9 would be higher than 10
  [9, 'build-10', 10],
  [19, 'build-19', null],
  [20, 'build-19', null],
  [18, 'v2.0.0', null],
])('build %s with the latest release %s', async (build, tag, newer) => {
  vi.stubGlobal('fetch', release(tag))
  expect(await findNewerBuild(build)).toBe(newer)
})

test('does not ask for a build without a number', async () => {
  const fetch = release('build-19')
  vi.stubGlobal('fetch', fetch)
  expect(await findNewerBuild(undefined)).toBeNull()
  expect(fetch).not.toHaveBeenCalled()
})

test('fails when GitHub refuses the request', async () => {
  vi.stubGlobal('fetch', async () => new Response('{}', { status: 403 }))
  await expect(findNewerBuild(18)).rejects.toThrow('403')
})
