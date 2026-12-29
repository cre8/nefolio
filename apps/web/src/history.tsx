import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { HistoryEntry } from '@wallet/core'
import { ArrowDownLeft, ArrowUpRight, ChevronRight, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { api, unwrap } from './api.ts'
import { useCredentialNames } from './credentials.tsx'
import { partyName } from './format.ts'
import { Button, ClaimNames, ErrorMessage, Panel, Party, Sheet } from './ui.tsx'

const TITLES = {
  issuance: { completed: 'Added', declined: 'Offer declined', failed: 'Could not be added' },
  presentation: { completed: 'Shared', declined: 'Request declined', failed: 'Not accepted' },
  deletion: { completed: 'Deleted', declined: 'Not deleted', failed: 'Not deleted' },
}
const ICONS = { issuance: ArrowDownLeft, presentation: ArrowUpRight, deletion: Trash2 }

const titleOf = ({ type, status }: HistoryEntry) => TITLES[type][status]
const timeOf = ({ createdAt }: HistoryEntry) =>
  new Date(createdAt).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })

function claimsTitle({ type, status }: HistoryEntry): string {
  if (type === 'issuance') return 'Data in this credential'
  if (status === 'declined') return 'Asked for, but not shared'
  // The response was sent, and the wallet can't know what the verifier did with it
  return status === 'failed' ? 'Sent, so the verifier may have it' : 'Shared data'
}

export function History({ onClose }: { onClose: () => void }) {
  const [openId, setOpenId] = useState<string>()
  const credentialName = useCredentialNames()
  const { data, error } = useQuery({
    queryKey: ['history'],
    queryFn: () => unwrap(api.history.$get()) as Promise<HistoryEntry[]>,
  })
  const open = data?.find(({ id }) => id === openId)
  if (open) return <Entry key={open.id} entry={open} onClose={() => setOpenId(undefined)} />

  return (
    <Sheet key="list" title="History" onClose={onClose}>
      <ErrorMessage error={error} />
      {data?.length === 0 && (
        <p className="py-6 text-center text-muted">Nothing yet. What you receive and share will be listed here.</p>
      )}
      <ul className="space-y-2">
        {data?.map((entry) => {
          const Icon = ICONS[entry.type]
          const names = entry.credentials.map(
            ({ credentialId, name }) => (credentialId && credentialName(credentialId)) ?? name
          )
          return (
            <li key={entry.id}>
              <button
                type="button"
                onClick={() => setOpenId(entry.id)}
                className="flex w-full items-center gap-3 rounded-2xl bg-surface p-4 text-left hover:opacity-80"
              >
                <span
                  className={`grid size-10 shrink-0 place-items-center rounded-full ${entry.status === 'failed' ? 'bg-bad text-on-bad' : 'bg-ground'}`}
                >
                  <Icon size={20} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-semibold">{partyName(entry.party)}</span>
                  <span className="block truncate text-sm">{[titleOf(entry), names.join(', ')].join(' · ')}</span>
                  <span className="block text-muted text-sm">{timeOf(entry)}</span>
                </span>
                <ChevronRight size={20} className="shrink-0 text-muted" />
              </button>
            </li>
          )
        })}
      </ul>
    </Sheet>
  )
}

function Entry({ entry, onClose }: { entry: HistoryEntry; onClose: () => void }) {
  const credentialName = useCredentialNames()
  const queryClient = useQueryClient()
  const [confirming, setConfirming] = useState(false)
  const remove = useMutation({
    mutationFn: () => unwrap(api.history[':id'].$delete({ param: { id: entry.id } })),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['history'] })
      onClose()
    },
  })

  return (
    <Sheet
      title={titleOf(entry)}
      onClose={onClose}
      busy={remove.isPending}
      footer={
        confirming && (
          <div className="space-y-3">
            <p className="text-center font-medium">
              Remove this from your history? You then can't look up any more who received which data.
            </p>
            <div className="flex gap-3">
              <Button variant="secondary" onClick={() => setConfirming(false)} disabled={remove.isPending}>
                Keep
              </Button>
              <Button variant="danger" onClick={() => remove.mutate()} disabled={remove.isPending}>
                Remove
              </Button>
            </div>
          </div>
        )
      }
    >
      <p className="text-muted">{timeOf(entry)}</p>
      {entry.reason && <ErrorMessage error={new Error(entry.reason)} />}
      <ErrorMessage error={remove.error} />
      {entry.type === 'deletion' ? (
        <Panel>
          <p className="text-muted text-sm">Issued by</p>
          <p className="break-words font-semibold text-lg">{partyName(entry.party)}</p>
        </Panel>
      ) : (
        <Party label={entry.type === 'issuance' ? 'Offered by' : 'Requested by'} party={entry.party} />
      )}
      {entry.credentials.map(({ credentialId, name, format, claims }, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: an entry doesn't change
        <Panel key={index}>
          <h3 className="font-semibold">{(credentialId && credentialName(credentialId)) ?? name}</h3>
          {entry.type !== 'deletion' && (
            <>
              <p className="mt-1 mb-3 text-muted text-sm">{claimsTitle(entry)}</p>
              <ClaimNames format={format} claims={claims} />
            </>
          )}
        </Panel>
      ))}
      {entry.type === 'presentation' && (
        <p className="text-center text-muted text-sm">The history has which data it was, but not the values.</p>
      )}
      {!confirming && (
        <Button variant="secondary" onClick={() => setConfirming(true)}>
          <Trash2 size={18} />
          Remove from history
        </Button>
      )}
    </Sheet>
  )
}
