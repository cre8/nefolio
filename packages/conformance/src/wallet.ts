import { TrustLists, Wallet, type WalletOptions } from '@wallet/core'
import { createMemoryStores, createMemoryTrustListCache } from '@wallet/core/memory'
import { createWalletProviderIdentity, TestWalletProvider } from '@wallet/core/provider'
import { webCrypto } from '@wallet/core/webcrypto'

export const REDIRECT_URI = 'https://wallet.example/callback'

/** So that a service that doesn't answer fails one test, and doesn't hold up all of them. */
export const TIMEOUT_MS = 30_000

const identity = await createWalletProviderIdentity()

/** A wallet that keeps everything in memory. */
export function createWallet(trustSources: string[], options: Partial<WalletOptions> = {}): Wallet {
  const fetchParty = ((url: string, init?: RequestInit) =>
    fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), ...init })) as never
  return new Wallet({
    ...createMemoryStores(),
    crypto: webCrypto,
    fetch: fetchParty,
    provider: new TestWalletProvider({ url: 'https://wallet.example', loadIdentity: async () => identity }),
    redirectUri: REDIRECT_URI,
    trust: new TrustLists({
      urls: trustSources,
      cache: createMemoryTrustListCache(),
      fetch: fetchParty,
      crypto: webCrypto,
    }),
    ...options,
  })
}
