import { displayOf, FORMAT_NAMES, type IssuerView, UNBOUND_HINT } from '@wallet/client'
import ChevronRight from 'lucide-react-native/icons/chevron-right'
import { Pressable, StyleSheet, View } from 'react-native'
import { RequestError } from './protocol-log.tsx'
import { useColors } from './theme.ts'
import { Panel, Party, Sheet, Text } from './ui.tsx'

/** What the user can get from an issuer that they entered the address of. */
export function IssuerSheet(props: {
  view: IssuerView
  onPick: (configurationId: string) => void
  onClose: () => void
  pending: boolean
  error: Error | null
}) {
  const { view, onPick, onClose, pending, error } = props
  const { issuer, credentials, unsupported } = view
  const colors = useColors()

  return (
    <Sheet
      title="What do you want to add?"
      onClose={onClose}
      busy={pending}
      footer={error && <RequestError error={error} />}
    >
      <Party label="Issuer" party={issuer} />
      <Panel>
        <Text weight="600">Credentials</Text>
        {credentials.length === 0 && (
          <Text size="sm" color="muted">
            This issuer has no credential that this wallet supports.
          </Text>
        )}
        {credentials.map(({ configurationId, name, format, display, unbound }) => (
          <Pressable
            key={configurationId}
            accessibilityRole="button"
            disabled={pending}
            onPress={() => onPick(configurationId)}
            style={({ pressed }) => [styles.credential, { opacity: pending ? 0.5 : pressed ? 0.7 : 1 }]}
          >
            <View style={styles.text}>
              <Text weight="500">{displayOf({ name, display }).name}</Text>
              <Text size="sm" color="muted">
                {unbound ? `${FORMAT_NAMES[format]} · ${UNBOUND_HINT}` : FORMAT_NAMES[format]}
              </Text>
            </View>
            <ChevronRight size={20} color={colors.muted} />
          </Pressable>
        ))}
      </Panel>
      {unsupported.length > 0 && (
        <Panel>
          <Text weight="600">Not supported by this wallet</Text>
          {unsupported.map(({ configurationId, name, reason }) => (
            <View key={configurationId}>
              <Text weight="500">{name}</Text>
              <Text size="sm" color="muted">
                {reason}
              </Text>
            </View>
          ))}
        </Panel>
      )}
    </Sheet>
  )
}

const styles = StyleSheet.create({
  credential: { minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 6 },
  text: { flex: 1, minWidth: 0 },
})
