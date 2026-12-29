import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test } from 'vitest'
import { createSafeFetch, isPublicAddress } from './safe-fetch.ts'

test.each([
  '127.0.0.1',
  '10.1.2.3',
  '169.254.169.254',
  '172.31.0.1',
  '192.168.1.1',
  '0.0.0.0',
  '255.255.255.255',
  '::1',
  '::ffff:127.0.0.1',
  '64:ff9b::7f00:1',
  'fd00::1',
  'fe80::1',
  'localhost',
])('%s is not public', (address) => {
  expect(isPublicAddress(address)).toBe(false)
})

test.each(['1.1.1.1', '172.32.0.1', '2606:4700:4700::1111'])('%s is public', (address) => {
  expect(isPublicAddress(address)).toBe(true)
})

test('does not connect to a local server', async () => {
  let requests = 0
  const server = createServer((_request, response) => {
    requests++
    response.end()
  })
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const { port } = server.address() as AddressInfo
  const fetch = createSafeFetch()

  for (const host of ['127.0.0.1', 'localhost', '[::1]', '2130706433']) {
    for (const protocol of ['http', 'https']) {
      await expect(fetch(`${protocol}://${host}:${port}/`, {}, { type: 'jwks' })).rejects.toThrow()
    }
  }
  expect(requests).toBe(0)
  await new Promise((resolve) => server.close(resolve))
})
