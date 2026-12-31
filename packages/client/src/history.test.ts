import type { HistoryEntry } from '@wallet/core'
import { expect, test } from 'vitest'
import { unseenIn, usesOf } from './history.ts'

const entry = (id: string, credentialIds: (string | undefined)[], changes: Partial<HistoryEntry> = {}) =>
  ({
    id,
    type: 'presentation',
    status: 'completed',
    credentials: credentialIds.map((credentialId) => ({ credentialId, name: 'PID', format: 'dc+sd-jwt', claims: [] })),
    ...changes,
  }) as HistoryEntry

test('has where a credential was used, also together with others or when it was not accepted', () => {
  const entries = [
    entry('with another', ['other', 'pid']),
    entry('not accepted', ['pid'], { status: 'failed' }),
    entry('declined', ['pid'], { status: 'declined' }),
    entry('of another with the same name', ['other']),
    entry('without an id', [undefined]),
    entry('added', ['pid'], { type: 'issuance' }),
    entry('deleted', ['pid'], { type: 'deletion' }),
    entry('shared', ['pid']),
  ]
  expect(usesOf(entries, 'pid').map(({ id }) => id)).toEqual(['with another', 'not accepted', 'shared'])
})

test('finds what the user did not see yet, as many as can be sent at once', () => {
  const entries = Array.from({ length: 120 }, (_, id) => ({ id: String(id), unseen: id % 2 === 0 || undefined }))
  const unseen = unseenIn(entries as HistoryEntry[])
  expect(unseen).toHaveLength(50)
  expect(unseen.slice(0, 2)).toEqual(['0', '2'])
  expect(unseenIn(undefined)).toEqual([])
})
