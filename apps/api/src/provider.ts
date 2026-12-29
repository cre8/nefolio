import { createWalletProviderIdentity, TestWalletProvider } from '@wallet/core/provider'
import { type Database, walletProvider } from './schema.ts'

/** The wallet provider of this server. Its key is kept, so that an issuer only has to trust its certificate once. */
export function createProvider(db: Database, webUrl: string): TestWalletProvider {
  const find = async () => (await db.select().from(walletProvider))[0]?.identity

  return new TestWalletProvider({
    url: `${webUrl}/api/wallet-provider`,
    loadIdentity: async () => {
      const existing = await find()
      if (existing) return existing

      // Of two requests at once the first one wins
      const identity = await createWalletProviderIdentity()
      await db.insert(walletProvider).values({ id: 'default', identity }).onConflictDoNothing()
      return (await find()) ?? identity
    },
  })
}
