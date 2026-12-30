import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { claimsTitle, type HistoryEntry, partyName, subjectOf, timeOf, titleOf, unwrap } from '@wallet/client'
import ArrowDownLeft from 'lucide-react-native/icons/arrow-down-left'
import ArrowUpRight from 'lucide-react-native/icons/arrow-up-right'
import ChevronRight from 'lucide-react-native/icons/chevron-right'
import Trash2 from 'lucide-react-native/icons/trash-2'
import { useState } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
import { api } from './api.ts'
import { useCredentialNames } from './credentials.tsx'
import { useColors } from './theme.ts'
import { Transactions } from './transactions.tsx'
import { Button, ClaimNames, ErrorMessage, Panel, Party, Row, Sheet, Text } from './ui.tsx'

const ICONS = { issuance: ArrowDownLeft, presentation: ArrowUpRight, deletion: Trash2 }

export function Activity() {
  const colors = useColors()
  const [openId, setOpenId] = useState<string>()
  const credentialName = useCredentialNames()
  const { data, error } = useQuery({
    queryKey: ['history'],
    queryFn: () => unwrap(api.history.$get()) as Promise<HistoryEntry[]>,
  })
  const open = data?.find(({ id }) => id === openId)

  return (
    <View style={{ gap: 8 }}>
      <ErrorMessage error={error} />
      {data?.length === 0 && (
        <Text color="muted" center>
          Nothing yet. What you receive and share will be listed here.
        </Text>
      )}
      {data?.map((entry) => {
        const Icon = ICONS[entry.type]
        const failed = entry.status === 'failed'
        const names = entry.credentials.map(
          ({ credentialId, name }) => (credentialId && credentialName(credentialId)) ?? name
        )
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
                {[titleOf(entry), subjectOf(entry, names)].join(' · ')}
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
    </View>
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
  entry: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 16, borderRadius: 16 },
  icon: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center', borderRadius: 20 },
  text: { flex: 1, minWidth: 0 },
})
