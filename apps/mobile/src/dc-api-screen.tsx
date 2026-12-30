import type { DcApiRequest } from '@animo-id/expo-digital-credentials-api/request-handler'
import { QueryClientProvider, useQuery } from '@tanstack/react-query'
import { type PresentationView, unwrap } from '@wallet/client'
import { SafeAreaProvider } from 'react-native-safe-area-context'
import { api } from './api.ts'
import { requestsToTry, selectPicked } from './dc-api-credential.ts'
import { RequestError } from './protocol-log.tsx'
import { queryClient } from './query-client.ts'
import { RequestSheet } from './request-sheet.tsx'
import { Sheet, SheetContext, Text } from './ui.tsx'

/** Shown over the browser, after the user picked a credential of this wallet in the picker of Android. */
export const DcApiScreen = ({ request }: { request: DcApiRequest }) => (
  <SafeAreaProvider>
    <QueryClientProvider client={queryClient}>
      <SheetContext value="inline">
        <Request request={request} />
      </SheetContext>
    </QueryClientProvider>
  </SafeAreaProvider>
)

async function receive(request: DcApiRequest): Promise<PresentationView> {
  if (request.platform !== 'android') throw new Error('Only Android is supported')
  // Only from Android, never from the request: the response is bound to it
  if (!request.origin) throw new Error('This wallet only answers websites, and this request is from an app.')

  const { requests, selection } = request
  let unsupported = new Error('This wallet does not support the protocol of this request.')
  for (const { protocol, data } of requestsToTry(requests, selection?.candidateRequestIndexes)) {
    const json = { protocol, data: data as Record<string, unknown>, origin: request.origin }
    try {
      return (await unwrap(api.requests['dc-api'].$post({ json }))) as PresentationView
    } catch (error) {
      if (!(error instanceof Error) || error.cause !== 'unsupported') throw error
      unsupported = error
    }
  }
  throw unsupported
}

function Request({ request }: { request: DcApiRequest }) {
  const { data, error } = useQuery({
    queryKey: ['dc-api-request'],
    queryFn: () => receive(request),
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  })
  const close = () => request.decline('The user declined')

  if (!data) {
    return (
      <Sheet title={error ? "This didn't work" : 'Share your data?'} onClose={close}>
        {error ? <RequestError error={error} /> : <Text color="muted">One moment…</Text>}
      </Sheet>
    )
  }
  const credentialIds = request.platform === 'android' ? (request.selection?.credentialIds ?? []) : []
  return (
    <RequestSheet
      request={data}
      picked={selectPicked(data, credentialIds)}
      onNext={() => {}}
      onClose={close}
      onResponse={(response) => {
        if (request.kind !== 'raw') throw new Error('Only Android is supported')
        return request.respond(response)
      }}
    />
  )
}
