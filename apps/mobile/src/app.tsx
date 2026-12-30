import { QueryClientProvider, useMutation } from '@tanstack/react-query'
import { type RequestView, unwrap } from '@wallet/client'
import { StatusBar } from 'expo-status-bar'
import HistoryIcon from 'lucide-react-native/icons/history'
import ScanLine from 'lucide-react-native/icons/scan-line'
import SettingsIcon from 'lucide-react-native/icons/settings'
import { useEffect, useState } from 'react'
import { BackHandler, ScrollView, StyleSheet, View } from 'react-native'
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context'
import { api, auth } from './api.ts'
import { Credentials, useCredentialList } from './credentials.tsx'
import { registerCredentials } from './dc-api.ts'
import { History } from './history.tsx'
import { type IncomingLink, useIncomingLink } from './links.ts'
import { queryClient } from './query-client.ts'
import { PasteLink, Scanner } from './receive-request.tsx'
import { AuthorizationResponse, RequestSheet } from './request-sheet.tsx'
import { Settings } from './settings.tsx'
import { SignIn } from './sign-in.tsx'
import { useColors } from './theme.ts'
import { Button, ErrorMessage, IconButton, Row, Text } from './ui.tsx'

export function App() {
  const colors = useColors()
  return (
    <SafeAreaProvider>
      <QueryClientProvider client={queryClient}>
        <StatusBar style="auto" />
        <View style={{ flex: 1, backgroundColor: colors.ground }}>
          <Main />
        </View>
      </QueryClientProvider>
    </SafeAreaProvider>
  )
}

function Main() {
  const session = auth.useSession()
  const { link, clearLink } = useIncomingLink()
  const userId = session.data?.user.id
  useEffect(() => {
    // Of another user, or of nobody
    if (!userId) queryClient.clear()
  }, [userId])

  if (session.data) {
    const { id, name } = session.data.user
    return <Home key={id} name={name} link={link} onLinkOpened={clearLink} />
  }
  return session.isPending ? null : <SignIn />
}

function Home({ name, link, onLinkOpened }: { name: string; link?: IncomingLink; onLinkOpened: () => void }) {
  const insets = useSafeAreaInsets()
  const colors = useColors()
  const [sheet, setSheet] = useState<'scan' | 'paste' | 'history' | 'settings'>()
  const [request, setRequest] = useState<{ view: RequestView; fromLink: boolean }>()
  const [response, setResponse] = useState<string>()
  const { data: credentials } = useCredentialList()

  const receive = useMutation({
    mutationFn: async ({ input, fromLink = false }: { input: string; fromLink?: boolean }) => ({
      view: (await unwrap(api.requests.$post({ json: { input } }))) as RequestView,
      fromLink,
    }),
    onSuccess: (request) => {
      setSheet(undefined)
      setRequest(request)
    },
  })

  const { mutate } = receive
  useEffect(() => {
    if (!link) return
    onLinkOpened()
    setSheet(undefined)
    if (link.type === 'request') mutate({ input: link.url, fromLink: true })
    else {
      setRequest(undefined)
      setResponse(link.url)
    }
  }, [link, onLinkOpened, mutate])
  useEffect(() => {
    if (credentials) {
      registerCredentials(credentials).catch((error) => console.warn('The credentials could not be registered', error))
    }
  }, [credentials])

  const open = (next: typeof sheet) => {
    receive.reset()
    setSheet(next)
  }
  const close = () => open(undefined)

  return (
    <View style={{ flex: 1 }}>
      <View style={[styles.header, { paddingTop: insets.top + 16 }]}>
        <View style={styles.name}>
          <Text size="sm" color="muted">
            Test wallet
          </Text>
          <Text size="2xl" weight="600" numberOfLines={1} accessibilityRole="header">
            {name}
          </Text>
        </View>
        <IconButton label="History" icon={HistoryIcon} onPress={() => open('history')} />
        <IconButton label="Settings" icon={SettingsIcon} onPress={() => open('settings')} />
      </View>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={styles.content}>
        <Credentials />
      </ScrollView>
      <View style={[styles.footer, { paddingBottom: insets.bottom + 16, backgroundColor: colors.ground }]}>
        {/* What was scanned or opened, as there is no sheet for it then */}
        {!sheet && <ErrorMessage error={receive.error} />}
        <Row>
          <Button icon={ScanLine} disabled={receive.isPending} onPress={() => open('scan')}>
            {receive.isPending ? 'Opening…' : 'Scan QR code'}
          </Button>
          <Button variant="secondary" disabled={receive.isPending} onPress={() => open('paste')}>
            Paste a link
          </Button>
        </Row>
      </View>

      {sheet === 'scan' && (
        <Scanner
          onClose={close}
          onResult={(input) => {
            close()
            mutate({ input })
          }}
        />
      )}
      {sheet === 'paste' && (
        <PasteLink
          onClose={close}
          onInput={(input) => mutate({ input })}
          pending={receive.isPending}
          error={receive.error}
        />
      )}
      {sheet === 'history' && <History onClose={close} />}
      {sheet === 'settings' && <Settings onClose={close} />}
      {response && <AuthorizationResponse url={response} onClose={() => setResponse(undefined)} />}
      {request && (
        <RequestSheet
          key={request.view.id}
          request={request.view}
          onNext={(view) => setRequest({ view, fromLink: request.fromLink })}
          onClose={(shared) => {
            setRequest(undefined)
            // Back to the website that opened the wallet
            if (shared && request.fromLink) BackHandler.exitApp()
          }}
        />
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 20, paddingBottom: 20 },
  name: { flex: 1, minWidth: 0 },
  content: { paddingHorizontal: 20, paddingBottom: 24 },
  footer: { gap: 12, paddingHorizontal: 20, paddingTop: 12 },
})
