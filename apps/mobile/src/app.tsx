import { QueryClientProvider, useMutation } from '@tanstack/react-query'
import { issuerOffer, type RequestView, unseenIn, unwrap } from '@wallet/client'
import { StatusBar } from 'expo-status-bar'
import History from 'lucide-react-native/icons/history'
import Plus from 'lucide-react-native/icons/plus'
import ScanLine from 'lucide-react-native/icons/scan-line'
import SettingsIcon from 'lucide-react-native/icons/settings'
import WalletCards from 'lucide-react-native/icons/wallet-cards'
import { useEffect, useState } from 'react'
import { BackHandler, Pressable, ScrollView, StyleSheet, View } from 'react-native'
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context'
import { api, auth } from './api.ts'
import { CatalogSheet } from './catalog.tsx'
import { useCredentialList } from './credential-list.ts'
import { Credentials } from './credentials.tsx'
import { registerCredentials, unregisterWallet } from './dc-api.ts'
import { DeferredCredentials } from './deferred.tsx'
import { Activity, useHistory } from './history.tsx'
import { IssuerSheet } from './issuer-sheet.tsx'
import { type IncomingLink, useIncomingLink } from './links.ts'
import { reportError } from './monitoring.ts'
import { useSettings } from './own-setup.tsx'
import { RequestError } from './protocol-log.tsx'
import { queryClient } from './query-client.ts'
import { passAuthorizationResponse, registerReceiving, unregisterReceiving } from './receive-credentials.ts'
import { PasteLink, Scanner } from './receive-request.tsx'
import { AuthorizationResponse, RequestSheet } from './request-sheet.tsx'
import { RevokedNotice } from './revoke-wallet.tsx'
import { Settings } from './settings.tsx'
import { SignIn } from './sign-in.tsx'
import { useColors } from './theme.ts'
import { IconButton, Text } from './ui.tsx'
import { UpdateNotice } from './update.tsx'

const TABS = [
  { id: 'overview', label: 'Overview', Icon: WalletCards },
  { id: 'activity', label: 'Activity', Icon: History },
  { id: 'settings', label: 'Settings', Icon: SettingsIcon },
] as const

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
  const isSignedOut = !session.data && !session.isPending && !session.error
  useEffect(() => {
    // Also when another device deleted the wallet or signed this one out. Android would keep the claims of its credentials
    if (isSignedOut) unregisterWallet().catch(reportError)
  }, [isSignedOut])

  if (session.data) {
    const { id, name } = session.data.user
    return <Home key={id} name={name} link={link} onLinkOpened={clearLink} />
  }
  return session.isPending ? null : <SignIn />
}

function Home({ name, link, onLinkOpened }: { name: string; link?: IncomingLink; onLinkOpened: () => void }) {
  const insets = useSafeAreaInsets()
  const colors = useColors()
  const [sheet, setSheet] = useState<'scan' | 'paste' | 'catalog'>()
  const [tab, setTab] = useState<(typeof TABS)[number]['id']>('overview')
  const [request, setRequest] = useState<{ view: RequestView; fromLink: boolean }>()
  const [response, setResponse] = useState<string>()
  const { data: credentials } = useCredentialList()
  const { data: settings } = useSettings()
  const revoked = Boolean(settings?.revokedAt)
  const settingsLoaded = settings !== undefined
  const news = unseenIn(useHistory().data).length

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
    setTab('overview')
    if (link.type === 'request') mutate({ input: link.url, fromLink: true })
    else {
      setRequest(undefined)
      // The offer can also be from a website, see `receive-screen.tsx`
      passAuthorizationResponse(link.url)
        .catch(() => false)
        .then((passed) => {
          if (!passed) setResponse(link.url)
        })
    }
  }, [link, onLinkOpened, mutate])
  useEffect(() => {
    if (credentials) {
      registerCredentials(credentials).catch((error) => {
        console.warn('The credentials could not be registered', error)
        reportError(error)
      })
    }
  }, [credentials])
  useEffect(() => {
    // Until then Android keeps what it was told before
    if (!settingsLoaded) return
    // A revoked wallet can still present, so its credentials stay registered
    const update = revoked ? unregisterReceiving : registerReceiving
    update().catch((error) => {
      console.warn('Android could not be told whether the wallet receives credentials', error)
      reportError(error)
    })
  }, [settingsLoaded, revoked])

  useEffect(() => {
    if (tab === 'overview') return
    const { remove } = BackHandler.addEventListener('hardwareBackPress', () => {
      setTab('overview')
      return true
    })
    return remove
  }, [tab])

  const open = (next: typeof sheet) => {
    receive.reset()
    setSheet(next)
  }
  const close = () => open(undefined)
  const issuer = request?.view.type === 'issuer' ? request.view : undefined

  return (
    <View style={{ flex: 1 }}>
      <View style={[styles.header, { paddingTop: insets.top + 16 }]}>
        {tab === 'overview' && (
          <Text size="sm" color="muted">
            Nefolio
          </Text>
        )}
        <View style={styles.title}>
          <Text size="2xl" weight="600" numberOfLines={1} accessibilityRole="header" style={{ flex: 1 }}>
            {tab === 'overview' ? name : TABS.find(({ id }) => id === tab)?.label}
          </Text>
          {tab === 'overview' && !revoked && (
            <IconButton
              label="Add a credential"
              icon={Plus}
              onPress={() => open('catalog')}
              disabled={receive.isPending}
            />
          )}
        </View>
      </View>
      <View style={{ flex: 1 }}>
        <ScrollView
          key={tab}
          style={{ flex: 1 }}
          contentContainerStyle={[styles.content, tab === 'overview' && { paddingBottom: 96 }]}
        >
          {tab === 'overview' && (
            <>
              <UpdateNotice />
              <RevokedNotice />
              <Credentials />
              <DeferredCredentials />
            </>
          )}
          {tab === 'activity' && <Activity />}
          {tab === 'settings' && <Settings />}
        </ScrollView>
        {tab === 'overview' && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={receive.isPending ? 'Opening…' : 'Scan QR code'}
            disabled={receive.isPending}
            onPress={() => open('scan')}
            style={({ pressed }) => [
              styles.scan,
              { backgroundColor: colors.action, borderColor: colors.ground },
              { opacity: receive.isPending ? 0.5 : pressed ? 0.8 : 1 },
            ]}
          >
            <ScanLine size={26} color={colors.onAction} />
          </Pressable>
        )}
      </View>
      {/* What was scanned or opened, as there is no sheet for it then */}
      {!sheet && !request && receive.error && (
        <View style={styles.error}>
          <RequestError error={receive.error} />
        </View>
      )}
      <View
        accessibilityRole="tablist"
        style={[styles.tabs, { paddingBottom: insets.bottom + 8, backgroundColor: colors.surface }]}
      >
        {TABS.map(({ id, label, Icon }) => {
          const selected = tab === id
          const count = id === 'activity' ? news : 0
          return (
            <Pressable
              key={id}
              accessibilityRole="tab"
              accessibilityState={{ selected }}
              accessibilityLabel={count > 0 ? `${label}, ${count} new` : label}
              onPress={() => {
                receive.reset()
                setTab(id)
              }}
              style={styles.tab}
            >
              <View style={[styles.tabIcon, selected && { backgroundColor: colors.ground }]}>
                <Icon size={22} color={selected ? colors.ink : colors.muted} />
                {count > 0 && (
                  <View style={[styles.count, { backgroundColor: colors.action }]}>
                    <Text size="sm" weight="600" color="onAction">
                      {count}
                    </Text>
                  </View>
                )}
              </View>
              <Text size="sm" weight={selected ? '600' : '400'} color={selected ? 'ink' : 'muted'}>
                {label}
              </Text>
            </Pressable>
          )
        })}
      </View>

      {sheet === 'scan' && (
        <Scanner
          revoked={revoked}
          onClose={close}
          onPaste={() => open('paste')}
          onResult={(input) => {
            close()
            mutate({ input })
          }}
        />
      )}
      {sheet === 'paste' && (
        <PasteLink
          revoked={revoked}
          onClose={close}
          onInput={(input) => mutate({ input })}
          pending={receive.isPending}
          error={receive.error}
        />
      )}
      {sheet === 'catalog' && (
        <CatalogSheet
          onClose={close}
          onPick={(input) => mutate({ input })}
          pending={receive.isPending}
          error={receive.error}
        />
      )}
      {response && <AuthorizationResponse url={response} onClose={() => setResponse(undefined)} />}
      {issuer && (
        <IssuerSheet
          view={issuer}
          onPick={(configurationId) => mutate({ input: issuerOffer(issuer, configurationId) })}
          onClose={() => {
            close()
            setRequest(undefined)
          }}
          pending={receive.isPending}
          error={receive.error}
        />
      )}
      {request && request.view.type !== 'issuer' && (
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
  header: { paddingHorizontal: 20, paddingBottom: 20 },
  title: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  content: { paddingHorizontal: 20, paddingBottom: 24 },
  scan: {
    ...{ position: 'absolute', right: 20, bottom: 16, width: 64, height: 64, borderRadius: 32, borderWidth: 2 },
    ...{ alignItems: 'center', justifyContent: 'center', elevation: 6 },
  },
  error: { paddingHorizontal: 20, paddingVertical: 12 },
  tabs: {
    ...{ flexDirection: 'row', paddingHorizontal: 12, paddingTop: 8 },
    ...{ borderTopLeftRadius: 24, borderTopRightRadius: 24, elevation: 12 },
  },
  tab: { flex: 1, alignItems: 'center', gap: 2, paddingVertical: 4 },
  count: {
    ...{ position: 'absolute', top: -2, right: 4, minWidth: 20, borderRadius: 10 },
    ...{ alignItems: 'center', paddingHorizontal: 4 },
  },
  tabIcon: { paddingHorizontal: 20, paddingVertical: 4, borderRadius: 16 },
})
