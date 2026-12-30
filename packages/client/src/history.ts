import type { HistoryEntry } from '@wallet/core'

const TITLES = {
  issuance: { completed: 'Added', declined: 'Offer declined', failed: 'Could not be added' },
  presentation: { completed: 'Shared', declined: 'Request declined', failed: 'Not accepted' },
  deletion: { completed: 'Deleted', declined: 'Not deleted', failed: 'Not deleted' },
}

export const titleOf = ({ type, status, renewed }: HistoryEntry) => (renewed ? 'Renewed' : TITLES[type][status])
export const timeOf = ({ createdAt }: HistoryEntry) =>
  new Date(createdAt).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })

/** What the claims of an entry are. */
export function claimsTitle({ type, status }: HistoryEntry): string {
  if (type === 'issuance') return 'Data in this credential'
  if (status === 'declined') return 'Asked for, but not shared'
  // The response was sent, and the wallet can't know what the verifier did with it
  return status === 'failed' ? 'Sent, so the verifier may have it' : 'Shared data'
}
