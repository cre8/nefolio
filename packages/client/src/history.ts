import type { HistoryEntry } from '@wallet/core'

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

export const titleOf = ({ type, status, renewed }: HistoryEntry) =>
  renewed ? RENEWAL_TITLES[status] : TITLES[type][status]
export const timeOf = ({ createdAt }: HistoryEntry) =>
  new Date(createdAt).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })

/** What the claims of an entry are. */
export function claimsTitle({ type, status }: HistoryEntry): string {
  if (type === 'issuance') return 'Data in this credential'
  if (status === 'declined') return 'Asked for, but not shared'
  // The response was sent, and the wallet can't know what the verifier did with it
  return status === 'failed' ? 'Sent, so the verifier may have it' : 'Shared data'
}
