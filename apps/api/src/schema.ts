import type {
  DeferredCredential,
  FullLog,
  HistoryEntry,
  LogAction,
  LogPart,
  PendingRequest,
  StoredCredential,
  TrustListState,
} from '@wallet/core'
import type { WalletProviderIdentity } from '@wallet/core/provider'
import { sql } from 'drizzle-orm'
import { type BaseSQLiteDatabase, index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import type { EncryptedValue } from './key-vault.ts'
import type { OwnSettings } from './own-settings.ts'
import type { News, PushSubscriptionData } from './push-subscriptions.ts'

const timestamp = (name: string) => integer(name, { mode: 'timestamp_ms' })

// The tables of Better Auth, with the property names it expects

export const user = sqliteTable(
  'user',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    email: text('email').notNull().unique(),
    emailVerified: integer('email_verified', { mode: 'boolean' }).notNull().default(false),
    image: text('image'),
    createdAt: timestamp('created_at').notNull(),
    updatedAt: timestamp('updated_at').notNull(),
    /** The day that a client last used the wallet, see `uses.ts`. Not `updatedAt`, which is that for the signer. */
    lastUsedAt: timestamp('last_used_at').$defaultFn(() => new Date()),
    /** Set from when the clean-up decided to delete the wallet until it is gone. It can't be used any more then. */
    abandonedAt: timestamp('abandoned_at'),
    /** When the user revoked the wallet, which is for good. See `attestation-status.ts`. */
    walletRevokedAt: timestamp('wallet_revoked_at'),
  },
  // Each time that a status list is signed, and most wallets are never revoked
  (table) => [index('user_wallet_revoked_at').on(table.walletRevokedAt).where(sql`wallet_revoked_at is not null`)]
)

const userId = () =>
  text('user_id')
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' })

export const session = sqliteTable(
  'session',
  {
    id: text('id').primaryKey(),
    expiresAt: timestamp('expires_at').notNull(),
    token: text('token').notNull().unique(),
    createdAt: timestamp('created_at').notNull(),
    updatedAt: timestamp('updated_at').notNull(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    userId: userId(),
  },
  (table) => [index('session_user_id').on(table.userId)]
)

export const account = sqliteTable(
  'account',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: userId(),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: timestamp('access_token_expires_at'),
    refreshTokenExpiresAt: timestamp('refresh_token_expires_at'),
    scope: text('scope'),
    password: text('password'),
    createdAt: timestamp('created_at').notNull(),
    updatedAt: timestamp('updated_at').notNull(),
  },
  (table) => [index('account_user_id').on(table.userId)]
)

export const verification = sqliteTable(
  'verification',
  {
    id: text('id').primaryKey(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: timestamp('expires_at').notNull(),
    createdAt: timestamp('created_at').notNull(),
    updatedAt: timestamp('updated_at').notNull(),
  },
  (table) => [index('verification_identifier').on(table.identifier)]
)

export const passkey = sqliteTable(
  'passkey',
  {
    id: text('id').primaryKey(),
    name: text('name'),
    publicKey: text('public_key').notNull(),
    userId: userId(),
    credentialID: text('credential_id').notNull(),
    counter: integer('counter').notNull(),
    deviceType: text('device_type').notNull(),
    backedUp: integer('backed_up', { mode: 'boolean' }).notNull(),
    transports: text('transports'),
    createdAt: timestamp('created_at'),
    aaguid: text('aaguid'),
  },
  (table) => [index('passkey_user_id').on(table.userId), index('passkey_credential_id').on(table.credentialID)]
)

// The wallet

/** Private keys, encrypted if the server has a secret for it, see `key-vault.ts`. */
export const holderKey = sqliteTable(
  'holder_key',
  {
    id: text('id').notNull(),
    userId: userId(),
    privateJwk: text('private_jwk', { mode: 'json' }).$type<Record<string, unknown> | EncryptedValue>().notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.id] })]
)

export const credential = sqliteTable(
  'credential',
  {
    id: text('id').notNull(),
    userId: userId(),
    data: text('data', { mode: 'json' }).$type<StoredCredential>().notNull(),
    /** Counts the changes, to notice when someone else made one in between. */
    revision: integer('revision').notNull().default(0),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.id] })]
)

/** Those that an issuer is still preparing. */
export const deferredCredential = sqliteTable(
  'deferred_credential',
  {
    id: text('id').notNull(),
    userId: userId(),
    data: text('data', { mode: 'json' }).$type<Omit<DeferredCredential, 'nextCheckAt'>>().notNull(),
    nextCheckAt: integer('next_check_at').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.id] })]
)

/** What a client reserved for a moment, so that no other one does the same at once. */
export const lease = sqliteTable(
  'lease',
  {
    name: text('name').notNull(),
    userId: userId(),
    expiresAt: integer('expires_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.name] })]
)

/**
 * What the server does for a credential without a client, see `background.ts`. A renewal has a row from when it is due, and a
 * deferred credential once the server asked for it.
 */
export const backgroundTask = sqliteTable(
  'background_task',
  {
    type: text('type').$type<'deferred' | 'renewal'>().notNull(),
    /** Of the deferred credential, or of the credential to renew. */
    id: text('id').notNull(),
    userId: userId(),
    /** Those that failed, since the last one that worked. */
    attempts: integer('attempts').notNull().default(0),
    /** Not set when the server gave up, or the issuer is preparing the new version. */
    nextAttemptAt: integer('next_attempt_at'),
    /** When the credential to renew was issued. Another one is a new reason to try. */
    issuedAt: integer('issued_at'),
  },
  (table) => [primaryKey({ columns: [table.userId, table.type, table.id] })]
)

/** The browsers that get a message when something happened without the user, see `push-subscriptions.ts`. */
export const pushSubscription = sqliteTable(
  'push_subscription',
  {
    /** A hash of its address, with which the browser finds out whether it is here. */
    id: text('id').notNull(),
    userId: userId(),
    /** Where it was turned on, so that it ends when that device is signed out. The session can have expired by now. */
    sessionId: text('session_id').notNull(),
    data: text('data', { mode: 'json' }).$type<PushSubscriptionData>().notNull(),
    createdAt: integer('created_at').notNull(),
    /** What it was not told yet. */
    pending: text('pending').$type<News>(),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: integer('next_attempt_at').notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.userId, table.id] })]
)

export const pendingRequest = sqliteTable(
  'pending_request',
  {
    id: text('id').notNull(),
    userId: userId(),
    data: text('data', { mode: 'json' }).$type<PendingRequest>().notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.id] })]
)

export const historyEntry = sqliteTable(
  'history_entry',
  {
    id: text('id').notNull(),
    userId: userId(),
    data: text('data', { mode: 'json' }).$type<HistoryEntry>().notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.id] })]
)

/** What was exchanged for a request, one row for each time that the client called the wallet for it. */
export const protocolLog = sqliteTable(
  'protocol_log',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: userId(),
    /** Of the request, which is also that of its history entry. */
    logId: text('log_id').notNull(),
    action: text('action').$type<LogAction>().notNull(),
    data: text('data', { mode: 'json' }).$type<LogPart>().notNull(),
    /** The same with all secrets and data of the user, for those who want that. Encrypted if the server has a secret for it. */
    full: text('full', { mode: 'json' }).$type<FullLog | EncryptedValue>(),
    /** Of `data`. */
    size: integer('size').notNull(),
    /** Set when it failed. So that failures can be listed without reading all of `data`. */
    failure: text('failure', { mode: 'json' }).$type<Pick<LogPart, 'flow' | 'party'> & { message: string }>(),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    index('protocol_log_user_id').on(table.userId, table.logId),
    index('protocol_log_created_at').on(table.createdAt),
  ]
)

/** What a user changed for their own wallet, see `own-settings.ts`. Most have no row, and use the settings of the server. */
export const walletSettings = sqliteTable('wallet_settings', {
  userId: userId().primaryKey(),
  data: text('data', { mode: 'json' }).$type<OwnSettings>().notNull(),
  /** Counts the changes, so that nothing is used that was cached before the last one. */
  revision: integer('revision').notNull().default(1),
})

/** The wallet provider of this server. It has one row, which is created when it is first needed. */
export const walletProvider = sqliteTable('wallet_provider', {
  id: text('id').primaryKey(),
  identity: text('identity', { mode: 'json' }).$type<WalletProviderIdentity | EncryptedValue>().notNull(),
})

/**
 * The entries on the status lists of the wallet provider, one for each attestation. They outlive the wallet, as issuers look
 * at them until they expire and nobody else may get the same one. Without the user they say nothing about whose they were.
 */
export const attestationStatus = sqliteTable(
  'attestation_status',
  {
    list: integer('list').notNull(),
    idx: integer('idx').notNull(),
    userId: text('user_id').references(() => user.id, { onDelete: 'set null' }),
    expiresAt: integer('expires_at').notNull(),
    revoked: integer('revoked', { mode: 'boolean' }).notNull().default(false),
  },
  (table) => [
    primaryKey({ columns: [table.list, table.idx] }),
    index('attestation_status_user_id').on(table.userId, table.revoked),
    // Each time that a list is signed, and most entries are never revoked
    index('attestation_status_revoked').on(table.list, table.idx).where(sql`revoked = 1`),
  ]
)

/** The trust lists as last fetched, for all users. Those that a user added are kept for them alone, see `own-lists.ts`. */
export const trustList = sqliteTable('trust_list', {
  url: text('url').primaryKey(),
  state: text('state', { mode: 'json' }).$type<TrustListState>().notNull(),
})

/** SQLite, whether it is a file (`db.ts`) or Cloudflare D1 (`worker.ts`). */
export type Database = BaseSQLiteDatabase<'async', unknown, typeof import('./schema.ts')>
