import { useMutation } from '@tanstack/react-query'
import { passkeyHint, SIGN_UP_CLOSED, WALLET_DELETED } from '@wallet/client'
import Fingerprint from 'lucide-react-native/icons/fingerprint-pattern'
import { useState } from 'react'
import { Image, KeyboardAvoidingView, ScrollView, StyleSheet, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { signIn, signUp } from './api.ts'
import { ChooseServer } from './choose-server.tsx'
import { lastDeletion } from './delete-wallet.tsx'
import { WALLET_URL } from './server.ts'
import { useSignUpAllowed } from './sign-up.ts'
import { Button, ErrorMessage, Field, Panel, Row, Text } from './ui.tsx'

export function SignIn() {
  const insets = useSafeAreaInsets()
  const [name, setName] = useState('')
  const signUpAllowed = useSignUpAllowed()
  const enter = useMutation({
    mutationFn: async (create: boolean) => {
      await (create ? signUp(name.trim()) : signIn())
      lastDeletion.done = false
    },
  })

  return (
    <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
      <ScrollView
        contentContainerStyle={[styles.content, { paddingTop: insets.top + 24, paddingBottom: insets.bottom + 24 }]}
        keyboardShouldPersistTaps="handled"
      >
        <View style={{ gap: 8 }}>
          <Image source={require('../assets/icon.png')} style={styles.icon} accessible={false} />
          <Text size="4xl" weight="600" center style={{ lineHeight: 42 }}>
            Nefolio
          </Text>
          <Text size="lg" color="muted" center>
            Your credentials. Wherever you are.
          </Text>
        </View>
        <View style={{ gap: 16 }}>
          {lastDeletion.done && (
            <Panel>
              <Text weight="600">{WALLET_DELETED}</Text>
              <Text size="sm" color="muted">
                {passkeyHint(new URL(WALLET_URL).hostname)}
              </Text>
            </Panel>
          )}
          <Row>
            <Button icon={Fingerprint} disabled={enter.isPending} onPress={() => enter.mutate(false)}>
              Open my wallet
            </Button>
          </Row>
          {signUpAllowed && (
            <>
              <Field
                label="Or create one: name of the wallet"
                value={name}
                onChangeText={setName}
                maxLength={64}
                placeholder="My test wallet"
              />
              <Row>
                <Button
                  variant="secondary"
                  disabled={enter.isPending || !name.trim()}
                  onPress={() => enter.mutate(true)}
                >
                  Create with a passkey
                </Button>
              </Row>
            </>
          )}
          {signUpAllowed === false && <Text center>{SIGN_UP_CLOSED}</Text>}
          <ErrorMessage error={enter.error} />
          <Text size="sm" color="muted" center>
            For testing issuers and verifiers only. The server keeps the keys and can use them without you, so don't add
            real credentials.
          </Text>
          <ChooseServer disabled={enter.isPending} />
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  )
}

const styles = StyleSheet.create({
  content: { flexGrow: 1, justifyContent: 'flex-end', gap: 32, paddingHorizontal: 20 },
  icon: { width: 96, height: 96, borderRadius: 24, marginBottom: 16, alignSelf: 'center' },
})
