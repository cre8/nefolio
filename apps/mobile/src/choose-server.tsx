import { useMutation } from '@tanstack/react-query'
import { useState } from 'react'
import { Platform, View } from 'react-native'
import { BUILD_WALLET_URL, changeServer, parseServer, WALLET_URL } from './server.ts'
import { Button, ErrorMessage, Field, Row, Sheet, Text } from './ui.tsx'

/** Which server the wallet is on. Only for the start page, as another server has other wallets. */
export function ChooseServer({ disabled }: { disabled: boolean }) {
  const [open, setOpen] = useState(false)
  if (Platform.OS === 'web') return null
  return (
    <View>
      <Text size="sm" color="muted" center>
        Server: {new URL(WALLET_URL).host}
      </Text>
      <Text
        size="sm"
        weight="600"
        center
        accessibilityRole="button"
        disabled={disabled}
        onPress={() => setOpen(true)}
        style={{ textDecorationLine: 'underline', paddingVertical: 8 }}
      >
        Use another server
      </Text>
      {open && <ServerSheet onClose={() => setOpen(false)} />}
    </View>
  )
}

function ServerSheet({ onClose }: { onClose: () => void }) {
  const [input, setInput] = useState(WALLET_URL === BUILD_WALLET_URL ? '' : WALLET_URL)
  const change = useMutation({ mutationFn: async (server: string) => changeServer(parseServer(server)) })
  // Not through `parseServer`, as it can be a local one with http
  const reset = useMutation({ mutationFn: () => changeServer(BUILD_WALLET_URL) })
  const pending = change.isPending || reset.isPending

  return (
    <Sheet
      title="Use another server"
      onClose={onClose}
      busy={pending}
      footer={
        <>
          <ErrorMessage error={change.error ?? reset.error} />
          <Row>
            <Button disabled={pending || !input.trim()} onPress={() => change.mutate(input)}>
              {pending ? 'One moment…' : 'Use this server'}
            </Button>
          </Row>
          {WALLET_URL !== BUILD_WALLET_URL && (
            <Row>
              <Button variant="secondary" disabled={pending} onPress={() => reset.mutate()}>
                {`Back to ${new URL(BUILD_WALLET_URL).host}`}
              </Button>
            </Row>
          )}
        </>
      }
    >
      <Text>
        Whoever runs the server of a wallet can read its credentials. So you can run your own, and use this app with it.
      </Text>
      <Field
        label="Address of the server"
        value={input}
        onChangeText={setInput}
        placeholder="wallet.example"
        autoCapitalize="none"
        autoCorrect={false}
        inputMode="url"
      />
      <Text size="sm" color="muted">
        Each server has its own wallets, so you can't open a wallet of one on another.
      </Text>
    </Sheet>
  )
}
