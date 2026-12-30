import { useQuery } from '@tanstack/react-query'
import {
  type CredentialDisplay,
  type CredentialFormatId,
  type CredentialView,
  cardLook,
  FORMAT_NAMES,
  guilloche,
  imageUrl,
  type Problem,
  partyName,
  problemLabel,
} from '@wallet/client'
import { Image, type ImageProps } from 'expo-image'
import { useState } from 'react'
import { StyleSheet, View } from 'react-native'
import Svg, { G, Path } from 'react-native-svg'
import { sessionHeaders, WALLET_URL } from './api.ts'
import { Text } from './ui.tsx'

/** An image of the issuer. The server of the wallet fetches it, which needs the session. */
function IssuerImage({ url, ...rest }: { url: string } & Omit<ImageProps, 'source'>) {
  const [failed, setFailed] = useState(false)
  const { data: headers } = useQuery({ queryKey: ['session-headers'], queryFn: sessionHeaders })
  const props = { ...rest, onError: () => setFailed(true) }
  if (failed) return null
  if (url.startsWith('data:')) return <Image {...props} source={{ uri: url }} />
  return headers ? <Image {...props} source={{ uri: `${WALLET_URL}${url}`, headers }} /> : null
}

/** The card of a credential in the wallet. */
export const StoredCredentialCard = ({ credential, problem }: { credential: CredentialView; problem?: Problem }) => (
  <CredentialCard
    {...credential}
    images={{ type: 'credentials', id: credential.id }}
    issuer={partyName({ name: credential.issuerName, identifier: credential.credentialIssuer })}
    problem={problem}
  />
)

export function CredentialCard(props: {
  /** Where the images of the issuer are from: a credential in the wallet, or an offer. */
  images?: Parameters<typeof imageUrl>[0]
  name: string
  format: CredentialFormatId
  issuer: string
  claims?: Record<string, unknown>
  display?: CredentialDisplay[]
  problem?: Problem
}) {
  const { images, format, issuer, problem } = props
  const { look, seed, holder, color, textColor } = cardLook(props)
  const background = images && look.backgroundImage

  return (
    <View style={[styles.card, { backgroundColor: color }]}>
      {!background && <Guilloche seed={seed} />}
      <View style={[styles.header, { paddingVertical: background ? 14 : 20 }]}>
        {images && look.logo && (
          <IssuerImage url={imageUrl(images, look.logo)} style={styles.logo} contentFit="contain" />
        )}
        <View style={styles.names}>
          <Text size="lg" weight="600" numberOfLines={1} style={{ color: textColor, lineHeight: 23 }}>
            {look.name}
          </Text>
          <Text size="sm" numberOfLines={1} style={{ color: textColor }}>
            {issuer}
          </Text>
        </View>
        <View style={styles.badge}>
          <Text size="xs" weight="500" style={{ color: '#fff' }}>
            {problem ? problemLabel(problem) : FORMAT_NAMES[format]}
          </Text>
        </View>
      </View>
      {images && background ? (
        // Below the name and not behind it, as most of these images have a logo and text themselves
        <IssuerImage
          url={imageUrl(images, background)}
          style={styles.background}
          contentFit="cover"
          contentPosition="bottom"
        />
      ) : (
        <Text size="xl" weight="500" numberOfLines={1} style={[styles.holder, { color: textColor }]}>
          {holder}
        </Text>
      )}
    </View>
  )
}

function Guilloche({ seed }: { seed: number }) {
  const { path, transforms } = guilloche(seed)
  return (
    <Svg viewBox="0 0 400 252" preserveAspectRatio="xMidYMid slice" style={StyleSheet.absoluteFill}>
      <G transform="translate(318 150)" fill="none" stroke="#fff" strokeOpacity={0.2} strokeWidth={0.7}>
        {transforms.map((transform) => (
          <Path key={transform} d={path} transform={transform} />
        ))}
      </G>
    </Svg>
  )
}

const styles = StyleSheet.create({
  card: {
    ...{ aspectRatio: 1.586, width: '100%', justifyContent: 'space-between', overflow: 'hidden', borderRadius: 16 },
    ...{ borderWidth: 1, borderColor: '#ffffff40' },
  },
  header: { flexDirection: 'row', alignItems: 'flex-start', gap: 12, paddingHorizontal: 20 },
  names: { flex: 1, minWidth: 0 },
  logo: { width: 40, height: 40, borderRadius: 8 },
  badge: { borderRadius: 12, paddingHorizontal: 10, paddingVertical: 3, backgroundColor: '#00000099' },
  background: { flex: 1, width: '100%' },
  holder: { paddingHorizontal: 20, paddingBottom: 18 },
})
