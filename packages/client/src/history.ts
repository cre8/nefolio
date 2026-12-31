import type { HistoryEntry } from '@wallet/core'
import { describeTransaction } from './transaction.ts'

const TITLES = {
  issuance: {
    pending: 'Requested',
    cancelled: 'Request cancelled',
    completed: 'Added',
    declined: 'Offer declined',
    failed: 'Could not be added',
  },
  presentation: {
    pending: 'Not shared',
    cancelled: 'Not shared',
    completed: 'Shared',
    declined: 'Request declined',
    failed: 'Not accepted',
  },
  deletion: {
    pending: 'Not deleted',
    cancelled: 'Not deleted',
    completed: 'Deleted',
    declined: 'Not deleted',
    failed: 'Not deleted',
  },
}

const RENEWAL_TITLES = {
  pending: 'Renewal requested',
  completed: 'Renewed',
  cancelled: 'Renewal cancelled',
  declined: 'Renewal declined',
  failed: 'Could not be renewed',
}

export function titleOf({ type, status, renewed, transactions }: HistoryEntry): string {
  if (transactions?.length && status === 'completed') return 'Confirmed'
  return renewed ? RENEWAL_TITLES[status] : TITLES[type][status]
}

/** What an entry was about, such as a payment or the names of the credentials. */
export const subjectOf = ({ transactions = [] }: HistoryEntry, names: string[]) =>
  (transactions.length > 0
    ? transactions.map((transaction) => {
        const { headline, detail } = describeTransaction(transaction)
        return [headline, detail].filter(Boolean).join(' ')
      })
    : names
  ).join(', ')

/**
 * Where a credential was used. A request that was declined is left out, but not one that failed: the verifier may have
 * received the data nonetheless.
 */
export const usesOf = (entries: HistoryEntry[], credentialId: string) =>
  entries.filter(
    ({ type, status, credentials }) =>
      type === 'presentation' &&
      status !== 'declined' &&
      credentials.some((credential) => credential.credentialId === credentialId)
  )

export const timeOf = ({ createdAt }: Pick<HistoryEntry, 'createdAt'>) =>
  new Date(createdAt).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })

/** What happened without the user since they last looked, not more than the server takes at once. */
export const unseenIn = (entries: HistoryEntry[] = []) =>
  entries
    .filter(({ unseen }) => unseen)
    .slice(0, 50)
    .map(({ id }) => id)

/** What the claims of an entry are. */
export function claimsTitle({ type, status }: HistoryEntry): string {
  if (type === 'issuance') return 'Data in this credential'
  if (status === 'declined') return 'Asked for, but not shared'
  // The response was sent, and the wallet can't know what the verifier did with it
  return status === 'failed' ? 'Sent, so the verifier may have it' : 'Shared data'
}
