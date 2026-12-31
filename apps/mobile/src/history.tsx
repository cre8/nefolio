import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  type ActivityItem,
  claimsTitle,
  failureParty,
  failureTitle,
  type HistoryEntry,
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
import ArrowDownLeft from 'lucide-react-native/icons/arrow-down-left'
import ArrowUpRight from 'lucide-react-native/icons/arrow-up-right'
import ChevronRight from 'lucide-react-native/icons/chevron-right'
import CircleAlert from 'lucide-react-native/icons/circle-alert'
import Trash2 from 'lucide-react-native/icons/trash-2'
import { useEffect, useState } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
import { api } from './api.ts'
import { useCredentialNames } from './credential-list.ts'
import { MistakeOutcome } from './mistake.tsx'
import { LogButton, LogSheet, useFailedRequests } from './protocol-log.tsx'
import { useColors } from './theme.ts'
import { Transactions } from './transactions.tsx'
import { Button, ClaimNames, ErrorMessage, Panel, Party, Row, Sheet, Text } from './ui.tsx'

const ICONS = { issuance: ArrowDownLeft, presentation: ArrowUpRight, deletion: Trash2 }

const MARKS = { bad: ['bad', 'onBad'], unclear: ['warn', 'onWarn'], none: ['ground', 'ink'] } as const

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
    <View style={styles.list}>
      <ErrorMessage error={error} />
      {items?.length === 0 && !isFetching && !error && (
        <Text color="muted" center>
          Nothing yet. What you receive and share will be listed here.
        </Text>
      )}
      <Entries
        items={items}
        news={news}
        namesOf={({ credentials }) =>
          credentials.map(({ credentialId, name }) => (credentialId && credentialName(credentialId)) ?? name)
        }
      />
    </View>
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
    <View style={styles.list}>
      <Text weight="600" accessibilityRole="header">
        Where you used it
      </Text>
      <ErrorMessage error={error} />
      {uses?.length === 0 && !isFetching && !error && (
        <Text size="sm" color="muted">
          No uses in your activity yet.
        </Text>
      )}
      <Entries items={all ? uses : uses?.slice(0, RECENT_USES)} />
      {uses && !all && uses.length > RECENT_USES && (
        <Row>
          <Button variant="secondary" onPress={() => setAll(true)}>
            {`Show all ${uses.length}`}
          </Button>
        </Row>
      )}
    </View>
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
  const colors = useColors()
  const [openId, setOpenId] = useState<string>()
  const open = items.find((item) => idOf(item) === openId)

  return (
    <>
      {items.map((item) => {
        const { Icon, mark = 'none', party, text, note, createdAt } = describe(item, namesOf)
        const [background, ink] = MARKS[mark]
        const id = idOf(item)
        return (
          <Pressable
            key={id}
            accessibilityRole="button"
            onPress={() => setOpenId(id)}
            style={[styles.entry, { backgroundColor: colors.surface }]}
          >
            <View style={[styles.icon, { backgroundColor: colors[background] }]}>
              <Icon size={20} color={colors[ink]} />
            </View>
            <View style={styles.text}>
              <Text weight="600" numberOfLines={1}>
                {party}
              </Text>
              {note && (
                <Text size="sm" numberOfLines={1}>
                  {note}
                </Text>
              )}
              <Text size="sm" numberOfLines={1}>
                {text}
              </Text>
              <Text size="sm" color="muted">
                {timeOf({ createdAt })}
              </Text>
            </View>
            {news.includes(id) && (
              <View style={[styles.new, { backgroundColor: colors.action }]}>
                <Text size="sm" weight="600" color="onAction">
                  New
                </Text>
              </View>
            )}
            <ChevronRight size={20} color={colors.muted} />
          </Pressable>
        )
      })}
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
          <>
            <Text weight="500" center>
              Remove this from your activity? You then can't look up any more who received which data.
            </Text>
            <Row>
              <Button variant="secondary" onPress={() => setConfirming(false)} disabled={remove.isPending}>
                Keep
              </Button>
              <Button variant="danger" onPress={() => remove.mutate()} disabled={remove.isPending}>
                Remove
              </Button>
            </Row>
          </>
        )
      }
    >
      <Text color="muted">{timeOf(entry)}</Text>
      <MistakeOutcome mistake={entry.mistake} party={partyName(entry.party)} />
      {entry.reason && <ErrorMessage error={new Error(entry.reason)} />}
      <ErrorMessage error={remove.error} />
      {entry.type === 'deletion' ? (
        <Panel>
          <Text size="sm" color="muted">
            Issued by
          </Text>
          <Text size="lg" weight="600">
            {partyName(entry.party)}
          </Text>
        </Panel>
      ) : (
        <Party label={entry.type === 'issuance' ? 'Offered by' : 'Requested by'} party={entry.party} />
      )}
      <Transactions transactions={entry.transactions} />
      {entry.credentials.map(({ credentialId, name, format, claims }, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: an entry doesn't change
        <Panel key={index}>
          <Text weight="600">{(credentialId && credentialName(credentialId)) ?? name}</Text>
          {entry.type !== 'deletion' && (
            <>
              <Text size="sm" color="muted">
                {claimsTitle(entry)}
              </Text>
              <ClaimNames format={format} claims={claims} />
            </>
          )}
        </Panel>
      ))}
      {entry.type === 'presentation' && (
        <Text size="sm" color="muted" center>
          Your activity has which data it was, but not the values.
        </Text>
      )}
      {hasLog(entry) && <LogButton id={entry.id} />}
      {!confirming && (
        <Row>
          <Button variant="secondary" icon={Trash2} onPress={() => setConfirming(true)}>
            Remove from activity
          </Button>
        </Row>
      )}
    </Sheet>
  )
}

const styles = StyleSheet.create({
  list: { gap: 8 },
  entry: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 16, borderRadius: 16 },
  icon: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center', borderRadius: 20 },
  text: { flex: 1, minWidth: 0 },
  new: { paddingHorizontal: 10, paddingVertical: 2, borderRadius: 12 },
})
