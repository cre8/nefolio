import { type ProviderCache, TestWalletProvider } from '@wallet/core/provider'
import type { KeyVault } from './key-vault.ts'

/** The wallet provider of this server. Its key is kept, so that an issuer only has to trust its certificate once. */
export const createProvider = (vault: KeyVault, webUrl: string, cache?: ProviderCache): TestWalletProvider =>
  new TestWalletProvider({ url: `${webUrl}/api/wallet-provider`, loadIdentity: vault.providerIdentity, cache })
