import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { claimsTitle, type HistoryEntry, partyName, subjectOf, timeOf, titleOf, unwrap, usesOf } from '@wallet/client'
import ArrowDownLeft from 'lucide-react-native/icons/arrow-down-left'
import ArrowUpRight from 'lucide-react-native/icons/arrow-up-right'
import ChevronRight from 'lucide-react-native/icons/chevron-right'
import Trash2 from 'lucide-react-native/icons/trash-2'
import { useState } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
import { api } from './api.ts'
import { useCredentialNames } from './credential-list.ts'
import { useColors } from './theme.ts'
import { Transactions } from './transactions.tsx'
import { Button, ClaimNames, ErrorMessage, Panel, Party, Row, Sheet, Text } from './ui.tsx'

const ICONS = { issuance: ArrowDownLeft, presentation: ArrowUpRight, deletion: Trash2 }

/** How many uses of a credential are shown before the user asks for all. */
const RECENT_USES = 3

const useHistory = () =>
  useQuery({ queryKey: ['history'], queryFn: () => unwrap(api.history.$get()) as Promise<HistoryEntry[]> })

export function Activity() {
  const credentialName = useCredentialNames()
  const { data, error } = useHistory()

  return (
    <View style={styles.list}>
      <ErrorMessage error={error} />
      {data?.length === 0 && (
        <Text color="muted" center>
          Nothing yet. What you receive and share will be listed here.
        </Text>
      )}
      <Entries
        entries={data}
        namesOf={({ credentials }) =>
          credentials.map(({ credentialId, name }) => (credentialId && credentialName(credentialId)) ?? name)
        }
      />
    </View>
  )
}

/** Where a credential was used, for the sheet of that credential. */
export function CredentialUses({ credentialId }: { credentialId: string }) {
  const [all, setAll] = useState(false)
  const { data, error } = useHistory()
  const uses = data && usesOf(data, credentialId)

  return (
    <View style={styles.list}>
      <Text weight="600" accessibilityRole="header">
        Where you used it
      </Text>
      <ErrorMessage error={error} />
      {uses?.length === 0 && (
        <Text size="sm" color="muted">
          No uses in your activity yet.
        </Text>
      )}
      <Entries entries={all ? uses : uses?.slice(0, RECENT_USES)} />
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
  entries?: HistoryEntry[]
  /** The names of the credentials, where it isn't clear which ones it is about. */
  namesOf?: (entry: HistoryEntry) => string[]
}) {
  const { entries = [], namesOf = () => [] } = props
  const colors = useColors()
  const [openId, setOpenId] = useState<string>()
  const open = entries.find(({ id }) => id === openId)

  return (
    <>
      {entries.map((entry) => {
        const Icon = ICONS[entry.type]
        const failed = entry.status === 'failed'
        return (
          <Pressable
            key={entry.id}
            accessibilityRole="button"
            onPress={() => setOpenId(entry.id)}
            style={[styles.entry, { backgroundColor: colors.surface }]}
          >
            <View style={[styles.icon, { backgroundColor: failed ? colors.bad : colors.ground }]}>
              <Icon size={20} color={failed ? colors.onBad : colors.ink} />
            </View>
            <View style={styles.text}>
              <Text weight="600" numberOfLines={1}>
                {partyName(entry.party)}
              </Text>
              <Text size="sm" numberOfLines={1}>
                {[titleOf(entry), subjectOf(entry, namesOf(entry))].filter(Boolean).join(' · ')}
              </Text>
              <Text size="sm" color="muted">
                {timeOf(entry)}
              </Text>
            </View>
            <ChevronRight size={20} color={colors.muted} />
          </Pressable>
        )
      })}
      {open && <Entry entry={open} onClose={() => setOpenId(undefined)} />}
    </>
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
})
