import { existsSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/libsql'
import { openDatabase } from './db.ts'
import { createKeyVault, type KeyVault, KeyVaultError } from './key-vault.ts'
import type { Database } from './schema.ts'
import * as schema from './schema.ts'
import { holderKey, passkey, user } from './schema.ts'

export interface MoveOptions {
  /** `file:` URLs. */
  walletUrl: string
  signerUrl: string
  /** What the keys in the database of the wallet are encrypted with, if they are. */
  walletSecret?: string
  signerSecret: string
  /** By default nothing is changed. */
  move?: boolean
}

export interface MoveResult {
  /** How many are in the wallet, and how many of them the signer doesn't have yet. */
  users: Count
  passkeys: Count
  keys: Count
  /**
   * Passkeys that are not moved. A user that the signer has got their passkeys with it, so these came later. The signer
   * can't tell whether the user added them or someone who changed the database of the wallet.
   */
  refusedPasskeys: number
}
interface Count {
  found: number
  missing: number
}

type FileDatabase = Awaited<ReturnType<typeof openDatabase>>

/** Why nothing was moved, for the operator. It never has a secret in it. */
export class MoveError extends Error {}

/**
 * Moves the keys of wallets that were created without a signer to its database, with the users and passkeys that it needs
 * to check their confirmations. The rest of the wallet stays, also the key of the wallet provider.
 *
 * It can be interrupted at any point and run again: the signer gets everything in one step, and only when all of it can be
 * read from there, the wallet deletes its keys in another step. Until then both have them.
 */
export async function moveToSigner(options: MoveOptions): Promise<MoveResult> {
  const { walletUrl, signerUrl, walletSecret, signerSecret, move = false } = options
  const [walletFile, signerFile] = [pathOf(walletUrl), pathOf(signerUrl)]
  // Otherwise an empty one would be created
  if (!existsSync(walletFile)) throw new MoveError(`There is no database of the wallet at ${walletFile}`)
  if (existsSync(signerFile) && realpathSync(walletFile) === realpathSync(signerFile)) {
    throw new MoveError('The wallet and the signer need a database each')
  }
  if (walletSecret === signerSecret) {
    throw new MoveError('The signer needs a secret of its own, as the wallet could otherwise decrypt the keys')
  }

  let wallet: FileDatabase | undefined
  let signer: FileDatabase | undefined
  try {
    if (move) {
      // Whoever else uses them has to be stopped, so there is no point in waiting
      wallet = await openDatabase(walletUrl, { timeout: 0 })
      signer = await openDatabase(signerUrl, { timeout: 0 })
      const result = await moveKeys(wallet, signer, walletSecret, signerSecret)
      await removeTraces(wallet)
      return result
    }
    wallet = await openReadOnly(walletUrl)
    signer = existsSync(signerFile) ? await openReadOnly(signerUrl) : undefined
    const known = signer && { db: signer, vault: createKeyVault(signer, signerSecret) }
    return (await compare(wallet, walletSecret, known)).result
  } catch (cause) {
    if (cause instanceof MoveError || !isBusy(cause)) throw cause
    throw new MoveError('A database is in use. Stop the wallet and the signer, and run this again', { cause })
  } finally {
    wallet?.$client.close()
    signer?.$client.close()
  }
}

async function moveKeys(
  wallet: FileDatabase,
  signer: FileDatabase,
  walletSecret: string | undefined,
  signerSecret: string
): Promise<MoveResult> {
  // Nobody else can write to the wallet from before its keys are read until they are deleted
  return wallet.transaction(async (walletTx) => {
    // Overwrites what is deleted. Without it, SQLite only marks the space as free
    await walletTx.run(sql`PRAGMA secure_delete = ON`)

    const { keys, result } = await signer.transaction(async (signerTx) => {
      const vault = createKeyVault(signerTx, signerSecret)
      const { missing, keys, result } = await compare(walletTx, walletSecret, { db: signerTx, vault })
      for (const { id, createdAt } of missing.users) {
        // Without the name, as when the wallet enrolls one, see `signer-app.ts`
        // As used now, see `use` there
        const values = { id, name: 'Wallet', email: `${id}@wallet.invalid`, createdAt, updatedAt: new Date() }
        await signerTx.insert(user).values(values)
      }
      for (const key of missing.passkeys) {
        await signerTx.insert(passkey).values({ ...key, id: crypto.randomUUID(), name: null })
      }
      for (const { userId, id, privateJwk } of missing.keys) await vault.addHolderKey(userId, id, privateJwk)
      return { keys, result }
    })

    // Read again as the signer will, now that they are written
    const vault = createKeyVault(signer, signerSecret)
    for (const { userId, id, privateJwk } of keys) {
      if (!isDeepStrictEqual(await vault.holderKey(userId, id), privateJwk)) {
        throw new MoveError(`The signer does not have the key '${id}' as expected. The wallet keeps all keys`)
      }
    }
    await walletTx.delete(holderKey)
    return result
  })
}

/** What the signer lacks. Reads and decrypts every key, so that nothing is changed when one of them can't be moved. */
async function compare(
  wallet: Database,
  walletSecret: string | undefined,
  signer: { db: Database; vault: KeyVault } | undefined
) {
  const keys = await readKeys({ db: wallet, vault: createKeyVault(wallet, walletSecret) }, 'wallet')
  const signerKeys = signer ? await readKeys(signer, 'signer') : []
  const users = await wallet.select({ id: user.id, createdAt: user.createdAt }).from(user)
  const passkeys = await wallet.select().from(passkey)

  const known = {
    keys: new Map(signerKeys.map((key) => [placeOf(key), key.privateJwk])),
    users: new Set(signer && (await signer.db.select({ id: user.id }).from(user)).map(({ id }) => id)),
    passkeys: new Map(
      signer && (await signer.db.select().from(passkey)).map((key) => [key.credentialID, key] as const)
    ),
  }
  for (const { credentialID, userId, publicKey } of passkeys) {
    const other = known.passkeys.get(credentialID)
    if (other && (other.userId !== userId || other.publicKey !== publicKey)) {
      throw new MoveError('The signer has a passkey of the wallet for another user or with another key')
    }
  }
  const missingKeys: Key[] = []
  for (const key of keys) {
    const stored = known.keys.get(placeOf(key))
    if (!stored) missingKeys.push(key)
    else if (!isDeepStrictEqual(stored, key.privateJwk)) {
      throw new MoveError(`The signer has another key with the id '${key.id}'`)
    }
  }

  const missing = {
    users: users.filter(({ id }) => !known.users.has(id)),
    passkeys: passkeys.filter(
      ({ credentialID, userId }) => !known.passkeys.has(credentialID) && !known.users.has(userId)
    ),
    keys: missingKeys,
  }
  const added = passkeys.filter(({ credentialID }) => !known.passkeys.has(credentialID))
  const result: MoveResult = {
    users: { found: users.length, missing: missing.users.length },
    passkeys: { found: passkeys.length, missing: missing.passkeys.length },
    keys: { found: keys.length, missing: missing.keys.length },
    refusedPasskeys: added.length - missing.passkeys.length,
  }
  return { keys, missing, result }
}

/**
 * Also after nothing was left to move, as an earlier run can have been interrupted right before this. Writes the file anew,
 * without the pages of what was deleted at any time, such as keys in the clear that were encrypted later on.
 */
async function removeTraces({ $client }: FileDatabase): Promise<void> {
  try {
    await $client.execute('VACUUM')
    // Only has an effect when the database has a write-ahead log, which would still have the old pages
    const { rows } = await $client.execute('PRAGMA wal_checkpoint(TRUNCATE)')
    if (rows[0]?.busy) throw new Error('SQLITE_BUSY')
  } catch (cause) {
    const message = 'The keys were moved, but copies can still be in the file of the wallet. Stop it and run this again'
    throw new MoveError(message, { cause })
  }
}

interface Key {
  userId: string
  id: string
  privateJwk: Record<string, unknown>
}
const placeOf = ({ userId, id }: Key) => JSON.stringify([userId, id])

async function readKeys({ db, vault }: { db: Database; vault: KeyVault }, name: 'wallet' | 'signer'): Promise<Key[]> {
  try {
    await vault.compareSecret()
    const keys: Key[] = []
    for (const row of await db.select().from(holderKey)) {
      keys.push({ ...row, privateJwk: await vault.readHolderKey(row) })
    }
    return keys
  } catch (cause) {
    // Its message has the name that the setting has on the server
    if (!(cause instanceof KeyVaultError)) throw cause
    const setting = `${name.toUpperCase()}_KEY_ENCRYPTION_SECRET`
    const message = `The keys of the ${name} can't be decrypted. ${setting} is missing, or not the one they were encrypted with`
    throw new MoveError(message, { cause })
  }
}

function isBusy(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return String((error as { code?: unknown }).code).startsWith('SQLITE_BUSY') || isBusy(error.cause)
}

/**
 * Without the migrations, as those would change it. So only read columns that were always there: `user` got new ones since, and
 * the tables of the keys and passkeys didn't.
 */
async function openReadOnly(url: string): Promise<FileDatabase> {
  const db = drizzle({ connection: { url }, schema })
  await db.$client.execute('PRAGMA query_only = ON')
  return db
}

function pathOf(url: string): string {
  if (!url.startsWith('file:')) throw new MoveError('Only databases that are files can be moved')
  // A relative one is not a valid file URL
  return url.startsWith('file:/') ? fileURLToPath(url) : url.slice('file:'.length)
}
