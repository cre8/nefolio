import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  type ActivityItem,
  claimsTitle,
  failureParty,
  failureTitle,
  hasLog,
  mergeActivity,
  partyName,
  subjectOf,
  timeOf,
  titleOf,
  unwrap,
  usesOf,
} from '@wallet/client'
import type { HistoryEntry } from '@wallet/core'
import { ArrowDownLeft, ArrowUpRight, ChevronRight, CircleAlert, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { api } from './api.ts'
import { useCredentialNames } from './credential-list.ts'
import { LogButton, LogSheet, useFailedRequests } from './protocol-log.tsx'
import { Transactions } from './transactions.tsx'
import { Button, ClaimNames, ErrorMessage, Panel, Party, Sheet } from './ui.tsx'

const ICONS = { issuance: ArrowDownLeft, presentation: ArrowUpRight, deletion: Trash2 }

/** How many uses of a credential are shown before the user asks for all. */
const RECENT_USES = 3

const useHistory = () =>
  useQuery({ queryKey: ['history'], queryFn: () => unwrap(api.history.$get()) as Promise<HistoryEntry[]> })

export function Activity() {
  const credentialName = useCredentialNames()
  const { data, error } = useHistory()
  const { data: failed } = useFailedRequests()
  const items = data && mergeActivity(data, failed)

  return (
    <>
      <ErrorMessage error={error} />
      {items?.length === 0 && (
        <p className="py-6 text-center text-muted">Nothing yet. What you receive and share will be listed here.</p>
      )}
      <Entries
        items={items}
        namesOf={({ credentials }) =>
          credentials.map(({ credentialId, name }) => (credentialId && credentialName(credentialId)) ?? name)
        }
      />
    </>
  )
}

/** Where a credential was used, for the sheet of that credential. */
export function CredentialUses({ credentialId }: { credentialId: string }) {
  const [all, setAll] = useState(false)
  const { data, error } = useHistory()
  const uses = data && mergeActivity(usesOf(data, credentialId))

  return (
    <section className="space-y-2">
      <h3 className="font-semibold">Where you used it</h3>
      <ErrorMessage error={error} />
      {uses?.length === 0 && <p className="text-muted text-sm">No uses in your activity yet.</p>}
      <Entries items={all ? uses : uses?.slice(0, RECENT_USES)} />
      {uses && !all && uses.length > RECENT_USES && (
        <Button variant="secondary" onClick={() => setAll(true)}>
          Show all {uses.length}
        </Button>
      )}
    </section>
  )
}

function Entries(props: {
  items?: ActivityItem[]
  /** The names of the credentials, where it isn't clear which ones it is about. */
  namesOf?: (entry: HistoryEntry) => string[]
}) {
  const { items = [], namesOf = () => [] } = props
  const [openId, setOpenId] = useState<string>()
  const open = items.find((item) => idOf(item) === openId)

  return (
    <>
      <ul className="space-y-2">
        {items.map((item) => {
          const { Icon, failed, party, text, createdAt } = describe(item, namesOf)
          const id = idOf(item)
          return (
            <li key={id}>
              <button
                type="button"
                onClick={() => setOpenId(id)}
                className="flex w-full items-center gap-3 rounded-2xl bg-surface p-4 text-left hover:opacity-80"
              >
                <span
                  className={`grid size-10 shrink-0 place-items-center rounded-full ${failed ? 'bg-bad text-on-bad' : 'bg-ground'}`}
                >
                  <Icon size={20} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-semibold">{party}</span>
                  <span className="block truncate text-sm">{text}</span>
                  <span className="block text-muted text-sm">{timeOf({ createdAt })}</span>
                </span>
                <ChevronRight size={20} className="shrink-0 text-muted" />
              </button>
            </li>
          )
        })}
      </ul>
      {open?.type === 'entry' && <Entry entry={open.entry} onClose={() => setOpenId(undefined)} />}
      {open?.type === 'failure' && <LogSheet id={open.failure.id} removable onClose={() => setOpenId(undefined)} />}
    </>
  )
}

const idOf = (item: ActivityItem) => (item.type === 'entry' ? item.entry : item.failure).id

function describe(item: ActivityItem, namesOf: (entry: HistoryEntry) => string[]) {
  if (item.type === 'failure') {
    const { failure } = item
    const text = `${failureTitle(failure)} · ${failure.message}`
    return { Icon: CircleAlert, failed: true, party: failureParty(failure), text, createdAt: failure.createdAt }
  }
  const { entry } = item
  return {
    Icon: ICONS[entry.type],
    failed: entry.status === 'failed',
    party: partyName(entry.party),
    text: [titleOf(entry), subjectOf(entry, namesOf(entry))].filter(Boolean).join(' · '),
    createdAt: entry.createdAt,
  }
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
              Remove this from your activity? You then can't look up any more who received which data.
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
      <Transactions transactions={entry.transactions} />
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
        <p className="text-center text-muted text-sm">Your activity has which data it was, but not the values.</p>
      )}
      {hasLog(entry) && <LogButton id={entry.id} />}
      {!confirming && (
        <Button variant="secondary" onClick={() => setConfirming(true)}>
          <Trash2 size={18} />
          Remove from activity
        </Button>
      )}
    </Sheet>
  )
}
