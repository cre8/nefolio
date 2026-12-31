import { useMutation, useQueryClient } from '@tanstack/react-query'
import { issuerOffer, unseenIn, unwrap } from '@wallet/client'
import type { DcApiRequest, RequestView } from '@wallet/core'
import { History, Plus, ScanLine, Settings as SettingsIcon, WalletCards } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api, auth } from './api.ts'
import { startedInApp } from './callback.ts'
import { CatalogSheet } from './catalog.tsx'
import { Credentials } from './credentials.tsx'
import { DeferredCredentials } from './deferred.tsx'
import { finishExtensionRequest, onExtensionRequest } from './extension.ts'
import { GetPage } from './get.tsx'
import { Activity, useHistory } from './history.tsx'
import { IssuerSheet } from './issuer-sheet.tsx'
import { useSyncedNotifications } from './notifications.tsx'
import { RequestError } from './protocol-log.tsx'
import { PasteLink, Scanner } from './receive-request.tsx'
import { AuthorizationResponse, RequestSheet } from './request-sheet.tsx'
import { ReturnToApp } from './return-to-app.tsx'
import { RevokedNotice, useRevokedAt } from './revoke-wallet.tsx'
import { Settings } from './settings.tsx'
import { SignIn } from './sign-in.tsx'
import { IconButton } from './ui.tsx'

/** Set when an issuer returns the user after they signed in there. */
let authorizationResponse = window.location.pathname === '/callback' ? window.location.href : undefined

const TABS = [
  { id: 'overview', label: 'Overview', Icon: WalletCards },
  { id: 'activity', label: 'Activity', Icon: History },
  { id: 'settings', label: 'Settings', Icon: SettingsIcon },
] as const

/** The download page is for everyone, also without a wallet. */
export const App = () => (/^\/get\/?$/.test(window.location.pathname) ? <GetPage /> : <Wallet />)

function Wallet() {
  const session = auth.useSession()
  const [asks, setAsks] = useState(() => authorizationResponse !== undefined && startedInApp())
  const queryClient = useQueryClient()
  const userId = session.data?.user.id
  useEffect(() => {
    // Of another user, or of nobody
    if (!userId) queryClient.clear()
  }, [userId, queryClient])

  // Before anything else, as the code of the issuer can only be used once
  if (asks) return <ReturnToApp onStay={() => setAsks(false)} />

  if (session.isPending) return null
  if (!session.data) return <SignIn />
  return <Home key={session.data.user.id} name={session.data.user.name} />
}

function Home({ name }: { name: string }) {
  const [sheet, setSheet] = useState<'scan' | 'paste' | 'catalog'>()
  const [tab, setTab] = useState<(typeof TABS)[number]['id']>('overview')
  const [request, setRequest] = useState<RequestView>()
  const [response, setResponse] = useState(authorizationResponse)
  // Only now, as the user may have to sign in first, and reload the page while they do. It is not kept in the history
  useEffect(() => {
    authorizationResponse = undefined
    if (window.location.pathname === '/callback') window.history.replaceState(null, '', '/')
  }, [])
  const revokedAt = useRevokedAt()
  useSyncedNotifications()
  const news = unseenIn(useHistory().data).length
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
      <header className="px-5 pt-[max(1.25rem,env(safe-area-inset-top))] pb-5">
        {tab === 'overview' && <p className="text-muted text-sm">Nefolio</p>}
        <div className="flex items-center justify-between gap-3">
          <h1 className="truncate font-semibold text-2xl leading-tight">
            {tab === 'overview' ? name : TABS.find(({ id }) => id === tab)?.label}
          </h1>
          {tab === 'overview' && !revokedAt && (
            <IconButton label="Add a credential" onClick={() => open('catalog')} disabled={receive.isPending}>
              <Plus size={20} />
            </IconButton>
          )}
        </div>
      </header>

      <main className={`flex-1 px-5 ${tab === 'overview' ? 'pb-24' : 'pb-6'}`}>
        {tab === 'overview' && (
          <>
            <RevokedNotice />
            <Credentials />
            <DeferredCredentials />
          </>
        )}
        {tab === 'activity' && <Activity />}
        {tab === 'settings' && <Settings />}
      </main>

      <footer className="sticky bottom-0">
        {tab === 'overview' && (
          <button
            type="button"
            aria-label={receive.isPending ? 'Opening…' : 'Scan QR code'}
            disabled={receive.isPending}
            onClick={() => open('scan')}
            className="absolute right-5 bottom-full mb-4 grid size-16 place-items-center rounded-full bg-action text-on-action shadow-lg ring-2 ring-ground transition active:scale-95"
          >
            <ScanLine size={26} className={receive.isPending ? 'animate-pulse' : ''} />
          </button>
        )}
        {/* What was scanned, as the scanner is closed by then */}
        {!sheet && !request && receive.error && (
          <div className="px-5 pb-3">
            <RequestError error={receive.error} />
          </div>
        )}
        <nav className="flex rounded-t-3xl bg-surface px-3 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] shadow-[0_-4px_16px_rgb(0_0_0/0.08)]">
          {TABS.map(({ id, label, Icon }) => (
            <button
              key={id}
              type="button"
              aria-current={tab === id ? 'page' : undefined}
              aria-label={id === 'activity' && news > 0 ? `${label}, ${news} new` : undefined}
              onClick={() => {
                receive.reset()
                setTab(id)
                window.scrollTo(0, 0)
              }}
              className={`flex flex-1 flex-col items-center gap-0.5 rounded-2xl py-1 text-sm ${tab === id ? 'font-semibold' : 'text-muted hover:text-ink'}`}
            >
              <span className={`relative rounded-full px-5 py-1 ${tab === id ? 'bg-ground' : ''}`}>
                <Icon size={22} />
                {id === 'activity' && news > 0 && (
                  <span
                    aria-hidden
                    className="absolute top-0 right-2 grid h-5 min-w-5 place-items-center rounded-full bg-action px-1 font-semibold text-on-action text-xs"
                  >
                    {news}
                  </span>
                )}
              </span>
              {label}
            </button>
          ))}
        </nav>
      </footer>

      {sheet === 'scan' && (
        <Scanner
          revoked={Boolean(revokedAt)}
          onClose={close}
          onPaste={() => open('paste')}
          onResult={(result) => {
            close()
            receive.mutate(result)
          }}
        />
      )}
      {sheet === 'paste' && (
        <PasteLink
          revoked={Boolean(revokedAt)}
          onClose={close}
          onInput={(input) => receive.mutate(input)}
          pending={receive.isPending}
          error={receive.error}
        />
      )}
      {sheet === 'catalog' && (
        <CatalogSheet
          onClose={close}
          onPick={(offer) => receive.mutate(offer)}
          pending={receive.isPending}
          error={receive.error}
        />
      )}
      {response && (
        <AuthorizationResponse url={response} onClose={() => finishExtensionRequest() || setResponse(undefined)} />
      )}
      {request?.type === 'issuer' && (
        <IssuerSheet
          view={request}
          onPick={(configurationId) => receive.mutate(issuerOffer(request, configurationId))}
          onClose={() => {
            close()
            setRequest(undefined)
          }}
          pending={receive.isPending}
          error={receive.error}
        />
      )}
      {request && request.type !== 'issuer' && (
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
