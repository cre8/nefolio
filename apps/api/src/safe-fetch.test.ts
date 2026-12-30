import { lookup } from 'node:dns'
import { createServer } from 'node:http'
import net, { type AddressInfo } from 'node:net'
import tls from 'node:tls'
import { expect, test, vi } from 'vitest'
import { createSafeFetch, isPublicAddress } from './safe-fetch.ts'

// The module as it is, until a test changes it
vi.mock('node:dns', async (original) => {
  const dns = await original<typeof import('node:dns')>()
  return { ...dns, lookup: vi.fn(dns.lookup) }
})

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
  // The first TLS connection can take seconds to prepare, so a blocked address must not get that far
  const connect = vi.spyOn(tls, 'connect')

  for (const host of ['127.0.0.1', 'localhost', '[::1]', '2130706433']) {
    for (const protocol of ['http', 'https']) {
      await expect(fetch(`${protocol}://${host}:${port}/`, {}, { type: 'jwks' })).rejects.toThrow()
    }
  }
  expect(requests).toBe(0)
  expect(connect).not.toHaveBeenCalled()
  connect.mockRestore()
  await new Promise((resolve) => server.close(resolve))
})

test('checks the address again when it connects, as the name can have another one by then', async () => {
  const answers = ['1.1.1.1', '127.0.0.1']
  vi.mocked(lookup).mockImplementation(((_name: string, _options: object, callback: (...result: unknown[]) => void) =>
    callback(null, [{ address: answers.shift(), family: 4 }])) as never)
  // Without TLS, which this doesn't need and which can take seconds to prepare
  const connect = vi
    .spyOn(tls, 'connect')
    .mockImplementation(((options: object) => net.connect(options as never)) as never)
  const failure = await createSafeFetch()('https://rebinding.example/', {}, { type: 'jwks' }).catch((error) => error)
  expect(failure.cause.message).toBe('The host has no public address')
  expect(answers).toEqual([])
  connect.mockRestore()
})
