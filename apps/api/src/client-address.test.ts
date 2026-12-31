import { expect, test } from 'vitest'
import { clientAddress, networkOf } from './client-address.ts'

const from = (forwarded: string | undefined, proxies: number) =>
  clientAddress(new Headers(forwarded === undefined ? {} : { 'X-Forwarded-For': forwarded }), '172.18.0.2', proxies)

test('only believes what trusted proxies added', () => {
  expect(from('1.1.1.1', 0)).toBe('172.18.0.2')
  expect(from('1.1.1.1', 1)).toBe('1.1.1.1')
  // The client sent the first one
  expect(from('9.9.9.9, 1.1.1.1', 1)).toBe('1.1.1.1')
  expect(from('9.9.9.9, 1.1.1.1, 10.0.0.1', 2)).toBe('1.1.1.1')
  // Also one in the own network
  expect(from('9.9.9.9, 192.168.1.5', 1)).toBe('192.168.1.5')
})

test('uses who connected when no proxy says anything useful', () => {
  expect(from(undefined, 1)).toBe('172.18.0.2')
  expect(from(' , ', 1)).toBe('172.18.0.2')
  expect(from('1.1.1.1, unknown', 1)).toBe('172.18.0.2')
})

test.each([
  ['1.1.1.1', '1.1.1.1'],
  ['::ffff:1.1.1.1', '1.1.1.1'],
  ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2::/64'],
  ['2001:DB8:1:2::1', '2001:db8:1:2::/64'],
  ['2001:0db8::1', '2001:db8:0:0::/64'],
  ['2001:db8::4:5:6:7:8', '2001:db8:0:4::/64'],
  ['::1', '0:0:0:0::/64'],
])('counts %s as %s', (address, network) => expect(networkOf(address)).toBe(network))
