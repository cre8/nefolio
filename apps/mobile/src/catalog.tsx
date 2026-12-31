import { useQuery } from '@tanstack/react-query'
import { displayOf, FORMAT_NAMES, issuerOffer, partyName, unwrap } from '@wallet/client'
import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native'
import { api } from './api.ts'
import { CARD_HEADER, CredentialCard } from './credential-card.tsx'
import { RequestError } from './protocol-log.tsx'
import { useColors } from './theme.ts'
import { ErrorMessage, Panel, Sheet, Text } from './ui.tsx'

/** The credentials that the user can pick, without a link of the issuer. */
export function CatalogSheet(props: {
  onPick: (offer: string) => void
  onClose: () => void
  pending: boolean
  error: Error | null
}) {
  const { onPick, onClose, pending, error } = props
  const colors = useColors()
  const catalogs = useQuery({ queryKey: ['catalogs'], queryFn: () => unwrap(api.catalogs.$get()) })

  return (
    <Sheet title="Add a credential" onClose={onClose} busy={pending} footer={error && <RequestError error={error} />}>
      {catalogs.isPending && <ActivityIndicator color={colors.muted} />}
      <ErrorMessage error={catalogs.error} />
      {catalogs.data?.length === 0 && (
        <Text color="muted">This wallet has no catalog. Scan the QR code of an issuer instead.</Text>
      )}
      {catalogs.data?.map(({ name, credentials, unavailable, error }, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: they are in the order of the settings, and names can be the same
        <View key={index} style={styles.catalog}>
          <Text weight="600">{name}</Text>
          {error && (
            <Text size="sm" color="muted">
              {error}
            </Text>
          )}
          {/* Stacked like the credentials in the wallet */}
          <View>
            {credentials.map((credential, position) => (
              <Pressable
                key={`${credential.issuer.identifier} ${credential.configurationId} ${credential.authorizationServer}`}
                accessibilityRole="button"
                accessibilityLabel={`${displayOf(credential).name}, ${FORMAT_NAMES[credential.format]}`}
                disabled={pending}
                onPress={() => onPick(issuerOffer(credential, credential.configurationId))}
                style={[position < credentials.length - 1 && { height: CARD_HEADER }, pending && { opacity: 0.5 }]}
              >
                <CredentialCard {...credential} images={{ type: 'catalogs' }} issuer={partyName(credential.issuer)} />
              </Pressable>
            ))}
          </View>
          {unavailable.length > 0 && (
            <Panel>
              <Text weight="600">Not available</Text>
              {unavailable.map(({ name, reason }, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: they are in the order of the catalog, and names can be the same
                <View key={`${index} ${name}`}>
                  <Text weight="500">{name}</Text>
                  <Text size="sm" color="muted">
                    {reason}
                  </Text>
                </View>
              ))}
            </Panel>
          )}
        </View>
      ))}
    </Sheet>
  )
}

const styles = StyleSheet.create({ catalog: { gap: 12 } })
