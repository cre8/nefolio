import type { KeyStore } from '@wallet/core'
import { createWalletProviderIdentity, type WalletProviderIdentity } from '@wallet/core/provider'
import { generateEs256KeyPair, signEs256 } from '@wallet/core/webcrypto'
import { and, eq, sql } from 'drizzle-orm'
import { fromBase64, toBase64 } from './base64.ts'
import { loggable } from './loggable.ts'
import { type Database, holderKey, walletProvider } from './schema.ts'

const PROVIDER_ID = 'default'

/** What is in the database in place of a key or another secret, when it is encrypted. */
export interface EncryptedValue {
  encrypted: 'A256GCM'
  iv: string
  ciphertext: string
}

type PrivateJwk = Record<string, unknown>

/** The setting doesn't fit to what is in the database. Only the operator can solve it, so the message is for them. */
export class KeyVaultError extends Error {}

const isEncrypted = (value: object): value is EncryptedValue => 'encrypted' in value

/**
 * Keeps the private keys in the database, encrypted when there is a `secret`. That protects a copy of the database, but
 * not against the server, which has the secret and uses the keys. `stored-secrets.ts` encrypts tokens with it.
 *
 * Keys from before there was a secret are encrypted when they are next used. The identity of the wallet provider always
 * comes first, and so shows whether the secret is the one that all other keys are encrypted with.
 */
export function createKeyVault(db: Database, secret: string | undefined) {
  if (secret && secret.length < 32) throw new Error('KEY_ENCRYPTION_SECRET needs at least 32 random characters')
  let derivedKey: Promise<CryptoKey> | undefined
  let secretFits = false

  const encryptionKey = (secret: string) => {
    derivedKey ??= deriveKey(secret)
    return derivedKey
  }

  /** `place` is the row of the value. It is authenticated, so a value that was moved to another row can't be read. */
  async function encrypt(secret: string, value: object, place: string[]): Promise<EncryptedValue> {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const data = new TextEncoder().encode(JSON.stringify(value))
    const ciphertext = await crypto.subtle.encrypt(parameters(iv, place), await encryptionKey(secret), data)
    return { encrypted: 'A256GCM', iv: toBase64(iv), ciphertext: toBase64(new Uint8Array(ciphertext)) }
  }

  async function decrypt<T>({ iv, ciphertext }: EncryptedValue, place: string[]): Promise<T> {
    if (!secret)
      throw new KeyVaultError('The database has encrypted keys, but KEY_ENCRYPTION_SECRET is not set on the server')
    const key = await encryptionKey(secret)
    const data = await crypto.subtle
      .decrypt(parameters(fromBase64(iv), place), key, fromBase64(ciphertext))
      .catch((cause) => {
        const message = 'A value could not be decrypted. KEY_ENCRYPTION_SECRET is not the one it was encrypted with'
        throw new KeyVaultError(message, { cause })
      })
    return JSON.parse(new TextDecoder().decode(data))
  }

  const findProvider = async () =>
    (await db.select().from(walletProvider).where(eq(walletProvider.id, PROVIDER_ID)))[0]?.identity
  const providerPlace = ['wallet_provider', PROVIDER_ID]

  /** Created when it is first needed. Of two requests at once the first one wins. */
  async function providerIdentity(): Promise<WalletProviderIdentity> {
    let stored = await findProvider()
    if (!stored) {
      const created = await createWalletProviderIdentity()
      const identity = secret ? await encrypt(secret, created, providerPlace) : created
      await db.insert(walletProvider).values({ id: PROVIDER_ID, identity }).onConflictDoNothing()
      stored = await findProvider()
    } else if (secret && !isEncrypted(stored)) {
      const identity = await encrypt(secret, stored, providerPlace)
      const inTheClear = sql`json_extract(${walletProvider.identity}, '$.encrypted') is null`
      await db
        .update(walletProvider)
        .set({ identity })
        .where(and(eq(walletProvider.id, PROVIDER_ID), inTheClear))
      stored = await findProvider()
    }
    if (!stored) throw new Error('The wallet provider could not be saved')
    return isEncrypted(stored) ? decrypt(stored, providerPlace) : stored
  }

  /** Before a key is written, as it would be lost with another secret, and unprotected with none. */
  async function checkSecret() {
    if (secretFits) return
    if (secret) {
      await providerIdentity()
      secretFits = true
      return
    }
    await compareSecret()
  }

  async function compareSecret(): Promise<void> {
    const stored = await findProvider()
    if (stored && isEncrypted(stored)) await decrypt(stored, providerPlace)
  }

  const holderPlace = (userId: string, id: string) => ['holder_key', userId, id]

  return {
    providerIdentity,

    encrypts: Boolean(secret),

    /** Throws when the secret is missing or another one than before. Changes nothing, for `move-to-signer.ts`. */
    compareSecret,

    /** A private key as it is in the database, also in the clear. Changes nothing either. */
    readHolderKey: ({ userId, id, privateJwk }: typeof holderKey.$inferSelect): Promise<PrivateJwk> | PrivateJwk =>
      isEncrypted(privateJwk) ? decrypt(privateJwk, holderPlace(userId, id)) : privateJwk,

    /** Encrypts another value for its place in the database. Returns nothing when there is no secret to do so. */
    async seal(value: object, place: string[]): Promise<EncryptedValue | undefined> {
      await checkSecret()
      return secret ? encrypt(secret, value, place) : undefined
    },

    /** Returns nothing when only this value can't be decrypted, and throws when the secret is missing or wrong. */
    async open<T>(value: EncryptedValue, place: string[]): Promise<T | undefined> {
      try {
        return await decrypt<T>(value, place)
      } catch (error) {
        if (!secret) throw error
        await checkSecret()
        console.error(
          `The secrets of a row in '${place[0]}' could not be decrypted, although others can`,
          loggable(error)
        )
        return undefined
      }
    },

    async addHolderKey(userId: string, id: string, privateJwk: PrivateJwk): Promise<void> {
      await checkSecret()
      const value = secret ? await encrypt(secret, privateJwk, holderPlace(userId, id)) : privateJwk
      await db.insert(holderKey).values({ id, userId, privateJwk: value })
    },

    async holderKey(userId: string, id: string): Promise<PrivateJwk | undefined> {
      const own = and(eq(holderKey.userId, userId), eq(holderKey.id, id))
      const [row] = await db.select().from(holderKey).where(own)
      if (!row) return undefined
      if (isEncrypted(row.privateJwk)) return decrypt(row.privateJwk, holderPlace(userId, id))
      if (secret) {
        await checkSecret()
        const privateJwk = await encrypt(secret, row.privateJwk, holderPlace(userId, id))
        const inTheClear = sql`json_extract(${holderKey.privateJwk}, '$.encrypted') is null`
        await db.update(holderKey).set({ privateJwk }).where(and(own, inTheClear))
      }
      return row.privateJwk
    },

    async deleteHolderKey(userId: string, id: string): Promise<void> {
      await db.delete(holderKey).where(and(eq(holderKey.userId, userId), eq(holderKey.id, id)))
    },
  }
}

export type KeyVault = ReturnType<typeof createKeyVault>

/** The keys of one user. */
export const createKeyStore = (vault: KeyVault, userId: string): KeyStore => ({
  async create() {
    const { publicJwk, privateJwk } = await generateEs256KeyPair()
    const keyId = crypto.randomUUID()
    await vault.addHolderKey(userId, keyId, privateJwk)
    return { keyId, publicJwk }
  },
  async sign(keyId, data) {
    const privateJwk = await vault.holderKey(userId, keyId)
    if (!privateJwk) throw new Error('Unknown key')
    return signEs256(privateJwk as Parameters<typeof signEs256>[0], data)
  },
  delete: (keyId) => vault.deleteHolderKey(userId, keyId),
})

const parameters = (iv: Uint8Array<ArrayBuffer>, place: string[]) => ({
  name: 'AES-GCM',
  iv,
  additionalData: new TextEncoder().encode(JSON.stringify(place)),
})

async function deriveKey(secret: string): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), 'HKDF', false, ['deriveKey'])
  const info = new TextEncoder().encode('nefolio key encryption')
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )
}
