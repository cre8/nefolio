import { expect, test, vi } from 'vitest'
import { parseServer } from './server.ts'

test('reads the address that the user types', () => {
  expect(parseServer(' wallet.example ')).toBe('https://wallet.example')
  expect(parseServer('Wallet.example:8443')).toBe('https://wallet.example:8443')
  expect(parseServer('https://wallet.example/get?a=b')).toBe('https://wallet.example')
  expect(() => parseServer('http://wallet.example')).toThrow('https')
  expect(() => parseServer('javascript://wallet.example')).toThrow('https')
  expect(() => parseServer('not a server')).toThrow('not the address')
  expect(() => parseServer('https://wallet.example/my wallet')).toThrow('not the address')
})

test('refuses a host that only browsers accept', () => {
  // As Chrome reads it, while Node.js already refuses it
  vi.stubGlobal(
    'URL',
    class {
      protocol = 'https:'
      hostname = 'wallet%22example'
      origin = 'https://wallet%22example'
    }
  )
  try {
    expect(() => parseServer('wallet"example')).toThrow('not the address')
  } finally {
    vi.unstubAllGlobals()
  }
})

test('only allows a local server without https where passkeys work with it', () => {
  const local = { allowLocalhost: true }
  expect(parseServer('localhost:8480', local)).toBe('http://localhost:8480')
  expect(parseServer('http://localhost:8480/', local)).toBe('http://localhost:8480')
  expect(parseServer('https://localhost:8480', local)).toBe('https://localhost:8480')
  expect(() => parseServer('http://localhost.example', local)).toThrow('https')
  expect(() => parseServer('ftp://localhost', local)).toThrow('https')
  expect(() => parseServer('http://localhost:8480')).toThrow('https')
})
