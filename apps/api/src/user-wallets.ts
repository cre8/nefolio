import { Wallet, type WalletOptions, type WalletStorage } from '@wallet/core'
import type { ProviderCache, TestWalletProvider } from '@wallet/core/provider'
import { webCrypto } from '@wallet/core/webcrypto'
import type { AndroidApp } from './android.ts'
import { revokedAt, takeStatus } from './attestation-status.ts'
import { createKeyVault, type KeyVault } from './key-vault.ts'
import { createProtocolLog, type ProtocolLogStore } from './protocol-log.ts'
import { createProvider } from './provider.ts'
import { createSetups, type Setup } from './setup.ts'
import { createLocalSigners, type Signers, type UserSigner } from './signers.ts'
import { createStatusListCache } from './status-lists.ts'
import { createStores } from './stores.ts'

type SetupOptions = Parameters<typeof createSetups>[0]

export interface UserWalletOptions extends SetupOptions {
  /** The origin that browsers and issuers reach the wallet at. */
  webUrl: string
  /** Set when there is an Android app for this wallet. */
  android?: AndroidApp
  /** Encrypts the private keys and the tokens in the database. Without it they are in there in the clear. */
  keyEncryptionSecret?: string
  /** What signs, when it is not this server itself. See `remote-signer.ts`. */
  signers?: Signers
  /** Let users choose something that the wallet does wrong in a request, to test an issuer or a verifier. */
  allowMistakes?: boolean
  /** Set when an app only lives for one request. */
  providerCache?: ProviderCache
}

/** The wallet of one user, with what it is made of. */
export interface UserWallet {
  wallet: Wallet
  storage: WalletStorage
  protocolLog: ProtocolLogStore
  signer: UserSigner
  setup: Setup
}

export interface UserWallets {
  signers: Signers
  vault: KeyVault
  provider: TestWalletProvider
  /** `fetch` is for what the wallet itself asks issuers and verifiers, when that has other limits than usual. */
  open: (userId: string, options?: { fetch?: WalletOptions['fetch'] }) => Promise<UserWallet>
}

/** Opens the wallets of users, for their requests in `app.ts` and for what the server does by itself in `background.ts`. */
export function createUserWallets(options: UserWalletOptions): UserWallets {
  const { db, webUrl, android, allowMistakes } = options
  const vault = createKeyVault(db, options.keyEncryptionSecret)
  const signers = options.signers ?? createLocalSigners({ db, vault, webUrl, android, allowMistakes })
  // A signer of its own is asked for each key, and can be down. So only `background.ts` does it then, and not the user who
  // happens to be next
  const cleanUp = !options.signers
  const deleteKey = (userId: string, keyId: string) => signers(userId).signer.deleteKey(keyId)
  const provider = createProvider(vault, webUrl, options.providerCache)
  const setupOf = createSetups(options)
  const statusLists = createStatusListCache(db)

  return {
    signers,
    vault,
    provider,
    async open(userId, { fetch = options.fetch } = {}) {
      const signer = signers(userId)
      const { storage } = createStores(db, userId, vault, deleteKey, { cleanUp })
      const setup = await setupOf(userId)
      const protocolLog = createProtocolLog(db, userId, { vault, keepsAll: setup.fullLog })
      const wallet = new Wallet({
        storage,
        signer: signer.signer,
        crypto: webCrypto,
        fetch,
        provider: provider.forWallet((expiresAt) => takeStatus(db, userId, expiresAt)),
        isRevoked: async () => (await revokedAt(db, userId)) !== undefined,
        trust: setup.trust,
        requireTrustedVerifiers: setup.requireTrustedVerifiers,
        clientId: setup.clientId,
        formerClientId: setup.serverClientId,
        redirectUri: `${webUrl}/callback`,
        statusLists,
        log: protocolLog,
        setup: setup.changes.length > 0 ? setup.changes : undefined,
        allowMistakes,
      })
      return { wallet, storage, protocolLog, signer, setup }
    },
  }
}
