import { beforeEach, expect, test, vi } from 'vitest'
import { unregisterWallet } from './dc-api.ts'

const native = vi.hoisted(() => ({ removeAllCredentials: vi.fn(), unregisterReceiving: vi.fn(), reportError: vi.fn() }))
vi.mock('@animo-id/expo-digital-credentials-api', () => ({
  isSupported: () => true,
  register: vi.fn(),
  removeAllCredentials: native.removeAllCredentials,
}))
vi.mock('./receive-credentials.ts', () => ({ unregisterReceiving: native.unregisterReceiving }))
vi.mock('./monitoring.ts', () => ({ reportError: native.reportError }))

beforeEach(() => {
  native.removeAllCredentials.mockReset().mockResolvedValue(undefined)
  native.unregisterReceiving.mockReset().mockResolvedValue(undefined)
})

test('lets the user sign out when Android can not stop offering the wallet for new credentials', async () => {
  const error = new Error('Not supported by Play services')
  native.unregisterReceiving.mockRejectedValue(error)
  await unregisterWallet()
  expect(native.removeAllCredentials).toHaveBeenCalledOnce()
  expect(native.reportError).toHaveBeenCalledWith(error)
})
