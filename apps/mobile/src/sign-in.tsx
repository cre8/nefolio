import { useMutation } from '@tanstack/react-query'
import Fingerprint from 'lucide-react-native/icons/fingerprint-pattern'
import { useState } from 'react'
import { KeyboardAvoidingView, ScrollView, StyleSheet, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { signIn, signUp } from './api.ts'
import { CredentialCard } from './credential-card.tsx'
import { Button, ErrorMessage, Field, Row, Text } from './ui.tsx'

export function SignIn() {
  const insets = useSafeAreaInsets()
  const [name, setName] = useState('')
  const enter = useMutation({ mutationFn: (create: boolean) => (create ? signUp(name.trim()) : signIn()) })

  return (
    <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
      <ScrollView
        contentContainerStyle={[styles.content, { paddingTop: insets.top + 24, paddingBottom: insets.bottom + 24 }]}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.card} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          <CredentialCard name="Person ID" format="dc+sd-jwt" issuer="Sample" />
        </View>
        <View style={{ gap: 8 }}>
          <Text size="4xl" weight="600" style={{ lineHeight: 42 }}>
            EUDI Test Wallet
          </Text>
          <Text size="lg" color="muted">
            Receive and present credentials to test issuers and verifiers.
          </Text>
        </View>
        <View style={{ gap: 16 }}>
          <Row>
            <Button icon={Fingerprint} disabled={enter.isPending} onPress={() => enter.mutate(false)}>
              Open my wallet
            </Button>
          </Row>
          <Field
            label="Or create one: name of the wallet"
            value={name}
            onChangeText={setName}
            maxLength={64}
            placeholder="My test wallet"
          />
          <Row>
            <Button variant="secondary" disabled={enter.isPending || !name.trim()} onPress={() => enter.mutate(true)}>
              Create with a passkey
            </Button>
          </Row>
          <ErrorMessage error={enter.error} />
          <Text size="sm" color="muted" center>
            For testing only. Keys are kept on the server without protection, so don't add real credentials.
          </Text>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  )
}

const styles = StyleSheet.create({
  content: { flexGrow: 1, justifyContent: 'flex-end', gap: 32, paddingHorizontal: 20 },
  card: { width: '72%', alignSelf: 'center', marginVertical: 24, transform: [{ rotate: '-6deg' }] },
})
