import { useMutation } from '@tanstack/react-query'
import { unwrap } from '@wallet/client'
import type { DcApiRequest, RequestView } from '@wallet/core'
import { History as HistoryIcon, ScanLine, Settings as SettingsIcon } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api, auth } from './api.ts'
import { Credentials } from './credentials.tsx'
import { finishExtensionRequest, onExtensionRequest } from './extension.ts'
import { History } from './history.tsx'
import { PasteLink, Scanner } from './receive-request.tsx'
import { AuthorizationResponse, RequestSheet } from './request-sheet.tsx'
import { Settings } from './settings.tsx'
import { SignIn } from './sign-in.tsx'
import { Button, ErrorMessage, IconButton } from './ui.tsx'

/** Set when an issuer returns the user after they signed in there. */
let authorizationResponse = window.location.pathname === '/callback' ? window.location.href : undefined

export function App() {
  const session = auth.useSession()

  if (session.isPending) return null
  if (!session.data) return <SignIn />
  return <Home key={session.data.user.id} name={session.data.user.name} />
}

function Home({ name }: { name: string }) {
  const [sheet, setSheet] = useState<'scan' | 'paste' | 'history' | 'settings'>()
  const [request, setRequest] = useState<RequestView>()
  const [response, setResponse] = useState(authorizationResponse)
  // Only now, as the user may have to sign in first, and reload the page while they do. It is not kept in the history
  useEffect(() => {
    authorizationResponse = undefined
    if (window.location.pathname === '/callback') window.history.replaceState(null, '', '/')
  }, [])
  const receive = useMutation({
    mutationFn: (input: string | DcApiRequest) =>
      typeof input === 'string'
        ? unwrap(api.requests.$post({ json: { input } }))
        : unwrap(api.requests['dc-api'].$post({ json: input })),
    onSuccess: (view) => {
      setSheet(undefined)
      setRequest(view as RequestView)
    },
  })

  const { mutate } = receive
  useEffect(() => onExtensionRequest(mutate), [mutate])

  const open = (next: typeof sheet) => {
    receive.reset()
    setSheet(next)
  }
  const close = () => open(undefined)

  return (
    <div className="mx-auto flex min-h-dvh max-w-lg flex-col">
      <header className="flex items-center justify-between gap-4 px-5 pt-[max(1.25rem,env(safe-area-inset-top))] pb-5">
        <div className="min-w-0">
          <p className="text-muted text-sm">Test wallet</p>
          <h1 className="truncate font-semibold text-2xl leading-tight">{name}</h1>
        </div>
        <div className="flex gap-2">
          <IconButton label="History" onClick={() => open('history')}>
            <HistoryIcon size={20} />
          </IconButton>
          <IconButton label="Settings" onClick={() => open('settings')}>
            <SettingsIcon size={20} />
          </IconButton>
        </div>
      </header>

      <main className="flex-1 px-5 pb-6">
        <Credentials />
      </main>

      <footer className="sticky bottom-0 space-y-3 bg-linear-to-t from-70% from-ground to-transparent px-5 pt-8 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
        {/* What was scanned, as the scanner is closed by then */}
        {!sheet && <ErrorMessage error={receive.error} />}
        <div className="flex gap-3">
          <Button disabled={receive.isPending} onClick={() => open('scan')}>
            <ScanLine size={20} />
            {receive.isPending ? 'Opening…' : 'Scan QR code'}
          </Button>
          <Button variant="secondary" disabled={receive.isPending} onClick={() => open('paste')}>
            Paste a link
          </Button>
        </div>
      </footer>

      {sheet === 'scan' && (
        <Scanner
          onClose={close}
          onResult={(result) => {
            close()
            receive.mutate(result)
          }}
        />
      )}
      {sheet === 'paste' && (
        <PasteLink
          onClose={close}
          onInput={(input) => receive.mutate(input)}
          pending={receive.isPending}
          error={receive.error}
        />
      )}
      {sheet === 'history' && <History onClose={close} />}
      {sheet === 'settings' && <Settings onClose={close} />}
      {response && (
        <AuthorizationResponse url={response} onClose={() => finishExtensionRequest() || setResponse(undefined)} />
      )}
      {request && (
        <RequestSheet
          key={request.id}
          request={request}
          onNext={setRequest}
          onClose={() => finishExtensionRequest() || setRequest(undefined)}
        />
      )}
    </div>
  )
}
