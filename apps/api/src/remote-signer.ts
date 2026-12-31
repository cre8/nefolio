import { type PresentationMistake, WalletError, type WalletErrorCode } from '@wallet/core'
import { and, eq } from 'drizzle-orm'
import { fromBase64, toBase64 } from './base64.ts'
import type { ConfirmationOptions } from './confirmation.ts'
import { createHealthCheck } from './health.ts'
import type { VerifiedPasskey } from './passkeys.ts'
import { type Database, holderKey, passkey } from './schema.ts'
import type { SignerCall } from './signer-app.ts'
import type { Signers, UserSigner } from './signers.ts'
import { createDeletion } from './wallet-deletion.ts'

const TIMEOUT_MS = 10_000

export interface RemoteSignerOptions extends Omit<ConfirmationOptions, 'userId'> {
  url: string
  token: string
  fetch?: (request: Request) => Promise<Response> | Response
}

export type EnrolledPasskey = Extract<SignerCall, { method: 'enroll' }>['passkey']

/**
 * Asks the signer that runs as a service of its own, see `signer-app.ts`. The passkeys are also in the database of the API,
 * as they are used to sign in. They are changed here only after the signer accepted it.
 */
export function createRemoteSigners({ url, token, fetch = globalThis.fetch, ...options }: RemoteSignerOptions) {
  const { db } = options

  async function call<T>(userId: string, body: SignerCall): Promise<T> {
    const response = await fetch(
      new Request(new URL(`/users/${encodeURIComponent(userId)}`, url), {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
    )
    const answer = (await response.json().catch(() => ({}))) as { result?: T; error?: string; message?: string }
    if (response.ok) return answer.result as T
    if (response.status === 422) throw new WalletError(answer.error as WalletErrorCode, answer.message ?? '')
    throw new Error(`The signer refused '${body.method}' with status ${response.status}: ${answer.error}`)
  }

  const signers: Signers = (userId): UserSigner => {
    const ownPasskey = (id: string) => and(eq(passkey.userId, userId), eq(passkey.id, id))
    const credentialOf = async (id: string) =>
      (await db.select().from(passkey).where(ownPasskey(id)))[0]?.credentialID ?? 'unknown'
    /**
     * For what is left here when a deletion was interrupted after the signer deleted its part. The signer then answers with
     * nothing. It has no passkey to check any more, and nothing to protect.
     */
    const rest = createDeletion({ ...options, userId })

    return {
      signer: {
        createKey: () => call(userId, { method: 'createKey' }),
        deleteKey: async (keyId) => void (await call(userId, { method: 'deleteKey', keyId })),
        signForIssuance: async (keyId, data) =>
          fromBase64(await call<string>(userId, { method: 'signForIssuance', keyId, data: toBase64(data) })),
        async approve(request, selection, confirmation) {
          const approval = await call<string | { id: string; mistake: PresentationMistake }>(userId, {
            method: 'approve',
            request: request as never,
            selection,
            confirmation,
          })
          const { id: approvalId, mistake } =
            typeof approval === 'string' ? { id: approval, mistake: undefined } : approval
          return {
            mistake,
            present: (copy) => call(userId, { method: 'present', approvalId, copy: copy as never }),
            respond: (copies) => call(userId, { method: 'respond', approvalId, copies: copies as never }),
          }
        },
      },
      startConfirmation: (request, selection) =>
        call(userId, { method: 'startConfirmation', request: request as never, selection }),
      passkeys: {
        startAdding: (names) => call(userId, { method: 'startAddingPasskey', ...names }),
        async add(name, registration, confirmation) {
          const body = { method: 'addPasskey', name, registration: registration as never, confirmation } as const
          const verified = await call<VerifiedPasskey>(userId, body)
          await db.insert(passkey).values({ ...verified, id: crypto.randomUUID(), name, userId, createdAt: new Date() })
          return verified
        },
        startRemoving: async (id) =>
          call(userId, { method: 'startRemovingPasskey', credentialID: await credentialOf(id) }),
        async remove(id, confirmation) {
          await call(userId, { method: 'removePasskey', credentialID: await credentialOf(id), confirmation })
          await db.delete(passkey).where(ownPasskey(id))
        },
      },
      deletion: {
        start: async () =>
          (await call<Awaited<ReturnType<typeof rest.start>> | null>(userId, { method: 'startDeletion' })) ??
          rest.start(),
        async approve(confirmation) {
          const approvalId = await call<string | null>(userId, { method: 'approveDeletion', confirmation })
          if (!approvalId) return rest.approve(confirmation)
          return () => call(userId, { method: 'delete', approvalId })
        },
        deleteUnused: () => call(userId, { method: 'deleteUnused' }),
      },
    }
  }

  return {
    signers,
    checkHealth: createHealthCheck('signer', async () => {
      const response = await fetch(new Request(new URL('/health', url), { signal: AbortSignal.timeout(TIMEOUT_MS) }))
      if (!response.ok) throw new Error(`It answered with status ${response.status}`)
    }),
    /** For a new wallet, before it can be used. */
    enroll: async (userId: string, first: EnrolledPasskey) =>
      void (await call(userId, { method: 'enroll', passkey: first })),
  }
}

/** Its wallets would stop working, as the signer has neither their keys nor their passkeys. */
export async function checkHasNoKeys(db: Database): Promise<void> {
  const [key] = await db.select({ id: holderKey.id }).from(holderKey).limit(1)
  if (key) {
    throw new Error(
      'The database has keys of wallets without SIGNER_URL. Move them to the signer first, see "Wallets from before" in docs/docker.md'
    )
  }
}
