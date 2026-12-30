import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type DeferredView, displayOf, nextCheckIn, nextCheckTime, unwrap } from '@wallet/client'
import Clock from 'lucide-react-native/icons/clock'
import { useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { api } from './api.ts'
import { useColors } from './theme.ts'
import { Button, ErrorMessage, Panel, Row, Text } from './ui.tsx'

/** The credentials that issuers are still preparing. It asks for them again as long as it is shown. */
export function DeferredCredentials() {
  const queryClient = useQueryClient()
  const { data = [] } = useQuery({
    queryKey: ['credentials', 'deferred'],
    queryFn: async () => {
      const { deferred, changed } = await unwrap(api['deferred-credentials'].check.$post())
      if (changed) {
        queryClient.invalidateQueries({ queryKey: ['credentials'], exact: true })
        queryClient.invalidateQueries({ queryKey: ['history'] })
      }
      return deferred as DeferredView[]
    },
    refetchInterval: ({ state }) => nextCheckIn(state.data),
  })
  if (data.length === 0) return null
  return (
    <View style={styles.list}>
      {data.map((deferred) => (
        <Deferred key={deferred.id} deferred={deferred} />
      ))}
    </View>
  )
}

function Deferred({ deferred }: { deferred: DeferredView }) {
  const colors = useColors()
  const queryClient = useQueryClient()
  const [confirming, setConfirming] = useState(false)
  const cancel = useMutation({
    mutationFn: () => unwrap(api['deferred-credentials'][':id'].$delete({ param: { id: deferred.id } })),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ['credentials'] }),
        queryClient.invalidateQueries({ queryKey: ['history'] }),
      ]),
  })
  const { name } = displayOf(deferred)
  const issuer = deferred.issuerName ?? new URL(deferred.credentialIssuer).host

  return (
    <Panel>
      <View style={styles.header}>
        <Clock size={24} color={colors.muted} />
        <View style={styles.text}>
          <Text weight="600">{deferred.renewal ? `New version of ${name}` : name}</Text>
          <Text size="sm">{issuer} is still preparing it.</Text>
          <Text size="sm" color="muted">
            {nextCheckTime(deferred)}
          </Text>
        </View>
      </View>
      <ErrorMessage error={cancel.error} />
      <Row>
        {confirming ? (
          <>
            <Button variant="secondary" onPress={() => setConfirming(false)} disabled={cancel.isPending}>
              Keep waiting
            </Button>
            <Button variant="danger" onPress={() => cancel.mutate()} disabled={cancel.isPending}>
              Stop waiting
            </Button>
          </>
        ) : (
          <Button variant="secondary" onPress={() => setConfirming(true)}>
            Cancel
          </Button>
        )}
      </Row>
    </Panel>
  )
}

const styles = StyleSheet.create({
  list: { marginTop: 24, gap: 12 },
  header: { flexDirection: 'row', gap: 12 },
  text: { flex: 1 },
})
