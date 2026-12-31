import { QueryClientProvider, useQuery } from '@tanstack/react-query'
import {
  type CredentialView,
  type DcApiIssuanceResponse,
  isWalletRevoked,
  type OfferView,
  REVOKED_NOTICE,
  type RequestView,
  unwrap,
  WALLET_REVOKED,
} from '@wallet/client'
import * as WebBrowser from 'expo-web-browser'
import { useCallback, useEffect, useState } from 'react'
import { SafeAreaProvider } from 'react-native-safe-area-context'
import { api } from './api.ts'
import { registerCredentials } from './dc-api.ts'
import { readOffer } from './dc-api-offer.ts'
import { reportError } from './monitoring.ts'
import { RequestError } from './protocol-log.tsx'
import { queryClient } from './query-client.ts'
import {
  closeReceiving,
  respondToWebsite,
  unregisterReceiving,
  useAuthorizationResponse,
} from './receive-credentials.ts'
import { AuthorizationResponse, RequestSheet } from './request-sheet.tsx'
import { Button, Row, Sheet, SheetContext, Text } from './ui.tsx'

/** Shown over the browser, after the user picked this wallet for a credential that a website offers. */
export const ReceiveScreen = ({ request }: { request: string | null }) => (
  <SafeAreaProvider>
    <QueryClientProvider client={queryClient}>
      <SheetContext value="inline">
        <Receive request={request} />
      </SheetContext>
    </QueryClientProvider>
  </SafeAreaProvider>
)

const receive = async (request: string | null) =>
  (await unwrap(api.requests['dc-api'].$post({ json: readOffer(request) }))) as OfferView

const close = () => void closeReceiving().catch(reportError)

// In the task of the website, so that this screen can close it again
const openIssuer = async (url: string) => void (await WebBrowser.openBrowserAsync(url, { createTask: false }))

/** The app also does this when it opens, which can be long after. Closing the screen before it is done stops it. */
async function registerReceived() {
  await registerCredentials((await unwrap(api.credentials.$get())) as CredentialView[])
}

function onIssued(response: DcApiIssuanceResponse) {
  respondToWebsite(response).catch(reportError)
  registerReceived().catch(reportError)
}

function Receive({ request }: { request: string | null }) {
  const { data, error } = useQuery({
    queryKey: ['dc-api-offer', request],
    queryFn: () => receive(request),
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  })
  const revoked = isWalletRevoked(error)
  useEffect(() => {
    // On another device, as Android would not have offered the wallet otherwise
    if (revoked) unregisterReceiving().catch(reportError)
  }, [revoked])
  // What the issuer asks for in place of signing in
  const [next, setNext] = useState<RequestView>()
  const [signInUrl, setSignInUrl] = useState<string>()
  const response = useAuthorizationResponse(signInUrl !== undefined)
  const signIn = useCallback(async (url: string) => {
    setSignInUrl(url)
    await openIssuer(url)
  }, [])

  if (response) return <AuthorizationResponse url={response} onIssued={onIssued} onClose={close} />
  if (signInUrl) {
    return (
      <Sheet
        title="Sign in at the issuer"
        onClose={close}
        footer={
          <Row>
            <Button variant="secondary" onPress={close}>
              Cancel
            </Button>
            <Button onPress={() => void openIssuer(signInUrl).catch(reportError)}>Open again</Button>
          </Row>
        }
      >
        <Text>The issuer is open in your browser. Once you signed in there, you come back here.</Text>
      </Sheet>
    )
  }
  if (revoked) {
    return (
      <Sheet title={WALLET_REVOKED} onClose={close}>
        <Text>{REVOKED_NOTICE}</Text>
      </Sheet>
    )
  }
  const view = next ?? data
  if (!view || view.type === 'issuer') {
    return (
      <Sheet title={error ? "This didn't work" : 'Add to your wallet?'} onClose={close}>
        {error ? <RequestError error={error} /> : <Text color="muted">One moment…</Text>}
      </Sheet>
    )
  }
  return (
    <RequestSheet
      key={view.id}
      request={view}
      onNext={setNext}
      onSignIn={signIn}
      onIssued={onIssued}
      onClose={() => close()}
    />
  )
}
