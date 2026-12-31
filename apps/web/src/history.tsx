import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  type ActivityItem,
  claimsTitle,
  failureParty,
  failureTitle,
  hasLog,
  markOf,
  mergeActivity,
  mistakeNote,
  partyName,
  subjectOf,
  timeOf,
  titleOf,
  unseenIn,
  unwrap,
  usesOf,
} from '@wallet/client'
import type { HistoryEntry } from '@wallet/core'
import { ArrowDownLeft, ArrowUpRight, ChevronRight, CircleAlert, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from './api.ts'
import { useCredentialNames } from './credential-list.ts'
import { MistakeOutcome } from './mistake.tsx'
import { LogButton, LogSheet, useFailedRequests } from './protocol-log.tsx'
import { Transactions } from './transactions.tsx'
import { Button, ClaimNames, ErrorMessage, Panel, Party, Sheet } from './ui.tsx'

const ICONS = { issuance: ArrowDownLeft, presentation: ArrowUpRight, deletion: Trash2 }

const MARKS = { bad: 'bg-bad text-on-bad', unclear: 'bg-warn text-on-warn', none: 'bg-ground' }

/** How many uses of a credential are shown before the user asks for all. */
const RECENT_USES = 3

export const useHistory = () =>
  useQuery({ queryKey: ['history'], queryFn: () => unwrap(api.history.$get()) as Promise<HistoryEntry[]> })

export function Activity() {
  const credentialName = useCredentialNames()
  const { data, error, isFetching } = useHistory()
  const { data: failed } = useFailedRequests()
  const items = data && mergeActivity(data, failed)
  const news = useNews(data)

  return (
    <>
      <ErrorMessage error={error} />
      {items?.length === 0 && !isFetching && !error && (
        <p className="py-6 text-center text-muted">Nothing yet. What you receive and share will be listed here.</p>
      )}
      <Entries
        items={items}
        news={news}
        namesOf={({ credentials }) =>
          credentials.map(({ credentialId, name }) => (credentialId && credentialName(credentialId)) ?? name)
        }
      />
    </>
  )
}

/** The entries to mark as new. The server is told that the user saw them, but here they stay marked until the user leaves. */
function useNews(entries?: HistoryEntry[]) {
  const queryClient = useQueryClient()
  const [news, setNews] = useState<string[]>([])
  const { mutate } = useMutation({
    mutationFn: (ids: string[]) => unwrap(api.history.seen.$post({ json: { ids } })),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['history'] }),
  })
  const unseen = unseenIn(entries)
  const added = unseen.filter((id) => !news.includes(id)).join(' ')
  useEffect(() => {
    if (!added) return
    const ids = added.split(' ')
    setNews((news) => [...news, ...ids])
    mutate(ids)
  }, [added, mutate])
  return news
}

/** Where a credential was used, for the sheet of that credential. */
export function CredentialUses({ credentialId }: { credentialId: string }) {
  const [all, setAll] = useState(false)
  const { data, error, isFetching } = useHistory()
  const uses = data && mergeActivity(usesOf(data, credentialId))

  return (
    <section className="space-y-2">
      <h3 className="font-semibold">Where you used it</h3>
      <ErrorMessage error={error} />
      {uses?.length === 0 && !isFetching && !error && (
        <p className="text-muted text-sm">No uses in your activity yet.</p>
      )}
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
  /** The ids of those that the user didn't see before. */
  news?: string[]
  /** The names of the credentials, where it isn't clear which ones it is about. */
  namesOf?: (entry: HistoryEntry) => string[]
}) {
  const { items = [], news = [], namesOf = () => [] } = props
  const [openId, setOpenId] = useState<string>()
  const open = items.find((item) => idOf(item) === openId)

  return (
    <>
      <ul className="space-y-2">
        {items.map((item) => {
          const { Icon, mark = 'none', party, text, note, createdAt } = describe(item, namesOf)
          const id = idOf(item)
          return (
            <li key={id}>
              <button
                type="button"
                onClick={() => setOpenId(id)}
                className="flex w-full items-center gap-3 rounded-2xl bg-surface p-4 text-left hover:opacity-80"
              >
                <span className={`grid size-10 shrink-0 place-items-center rounded-full ${MARKS[mark]}`}>
                  <Icon size={20} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-semibold">{party}</span>
                  {note && <span className="block truncate text-sm">{note}</span>}
                  <span className="block truncate text-sm">{text}</span>
                  <span className="block text-muted text-sm">{timeOf({ createdAt })}</span>
                </span>
                {news.includes(id) && <NewLabel />}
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

const NewLabel = () => (
  <span className="shrink-0 rounded-full bg-action px-2.5 py-0.5 font-semibold text-on-action text-sm">New</span>
)

const idOf = (item: ActivityItem) => (item.type === 'entry' ? item.entry : item.failure).id

function describe(item: ActivityItem, namesOf: (entry: HistoryEntry) => string[]) {
  if (item.type === 'failure') {
    const { failure } = item
    const text = `${failureTitle(failure)} · ${failure.message}`
    return {
      Icon: CircleAlert,
      mark: 'bad' as const,
      party: failureParty(failure),
      text,
      createdAt: failure.createdAt,
    }
  }
  const { entry } = item
  return {
    Icon: ICONS[entry.type],
    mark: markOf(entry),
    party: partyName(entry.party),
    text: [titleOf(entry), subjectOf(entry, namesOf(entry))].filter(Boolean).join(' · '),
    note: mistakeNote(entry),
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
      <MistakeOutcome mistake={entry.mistake} party={partyName(entry.party)} />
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
          <h3 className="break-words font-semibold">{(credentialId && credentialName(credentialId)) ?? name}</h3>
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
