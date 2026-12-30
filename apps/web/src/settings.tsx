import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { unwrap } from '@wallet/client'
import type { InferResponseType } from 'hono/client'
import { ChevronRight, CircleAlert, Download, LogOut, MonitorSmartphone, RefreshCw } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { api, auth } from './api.ts'
import { Button, ErrorMessage, INPUT, Panel, Sheet } from './ui.tsx'

const ROLES = {
  pid: 'PID providers',
  attestation: 'Attestation providers',
  access: 'Access certificate authorities',
  registration: 'Registrars',
}

type TrustList = InferResponseType<(typeof api)['trust-lists']['$get'], 200>[number]

const trustListTitle = ({ list }: TrustList) => (list ? ROLES[list.role] : 'Not loaded')

function TrustLists() {
  const [openUrl, setOpenUrl] = useState<string>()
  const { data, error } = useQuery({
    queryKey: ['trust-lists'],
    queryFn: () => unwrap(api['trust-lists'].$get()),
  })
  const open = data?.find(({ url }) => url === openUrl)

  return (
    <Panel>
      <h3 className="font-semibold">Trust lists</h3>
      <p className="mt-1 text-muted text-sm">
        Issuers and verifiers are trusted when their certificate comes from one of these lists.
      </p>
      <ErrorMessage error={error} />
      {data?.length === 0 && <p className="mt-3 text-sm">None, so nobody is trusted.</p>}
      <ul className="mt-2 divide-y divide-line">
        {data?.map((trustList) => {
          const { url, list, error } = trustList
          return (
            <li key={url}>
              <button
                type="button"
                onClick={() => setOpenUrl(url)}
                className="flex min-h-11 w-full items-center gap-3 py-3 text-left hover:opacity-80"
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{trustListTitle(trustList)}</span>
                  <span className="block truncate text-muted text-sm">
                    {list ? `${list.entities.length} trusted · ${list.operator}` : url}
                  </span>
                </span>
                {error && <CircleAlert size={20} aria-label="Has a problem" className="shrink-0" />}
                <ChevronRight size={20} className="shrink-0 text-muted" />
              </button>
            </li>
          )
        })}
      </ul>
      {open && <TrustListSheet trustList={open} onClose={() => setOpenUrl(undefined)} />}
    </Panel>
  )
}

/** With fewer entries they are all in view, and a search would only be in the way. */
const SEARCH_FROM = 8

function TrustListSheet({ trustList, onClose }: { trustList: TrustList; onClose: () => void }) {
  const { url, checkedAt, list, error } = trustList
  const [search, setSearch] = useState('')
  const queryClient = useQueryClient()
  const check = useMutation({
    mutationFn: () => unwrap(api['trust-lists'].check.$post()),
    onSuccess: (lists) => queryClient.setQueryData(['trust-lists'], lists),
  })
  const entities = list?.entities.filter((name) => name.toLowerCase().includes(search.trim().toLowerCase()))

  return (
    <Sheet title={trustListTitle(trustList)} onClose={onClose}>
      {error && <p className="break-words rounded-2xl bg-warn p-4 text-on-warn text-sm">{error}</p>}
      <ErrorMessage error={check.error} />
      <Panel>
        <dl className="space-y-3 text-sm">
          {list && (
            <>
              <Detail label="Published by">{list.operator}</Detail>
              <Detail label="Valid until">{new Date(list.nextUpdate).toLocaleDateString()}</Detail>
            </>
          )}
          <Detail label="Last checked">{new Date(checkedAt).toLocaleString()}</Detail>
          <Detail label="Source">{url}</Detail>
        </dl>
      </Panel>
      {list && (
        <Panel>
          <h3 className="font-semibold">Trusted ({list.entities.length})</h3>
          {list.entities.length >= SEARCH_FROM && (
            <input
              type="search"
              aria-label="Search this list"
              placeholder="Search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              className={`mt-3 ${INPUT}`}
            />
          )}
          <ul className="mt-2 divide-y divide-line text-sm">
            {entities?.map((name) => (
              <li key={name} className="break-words py-2.5 last:pb-0">
                {name}
              </li>
            ))}
          </ul>
          {entities?.length === 0 && (
            <p className="text-muted text-sm">{search ? 'Nobody with this name' : 'Nobody is on this list'}</p>
          )}
        </Panel>
      )}
      <Button variant="secondary" onClick={() => check.mutate()} disabled={check.isPending}>
        <RefreshCw size={18} className={check.isPending ? 'animate-spin' : ''} />
        {check.isPending ? 'Checking…' : 'Check all lists again'}
      </Button>
    </Sheet>
  )
}

const Detail = ({ label, children }: { label: string; children: ReactNode }) => (
  <div>
    <dt className="text-muted">{label}</dt>
    <dd className="break-words font-medium">{children}</dd>
  </div>
)

/** Empty when it wasn't built by the workflow. */
const COMMIT: string = import.meta.env.VITE_COMMIT

/** The browser keeps the web app, so it can be older than the server. */
function Version() {
  const { data, error } = useQuery({ queryKey: ['health'], queryFn: () => unwrap(api.health.$get()) })
  return (
    <Panel>
      <h3 className="font-semibold">Version</h3>
      <dl className="mt-3 space-y-3 text-sm">
        <Detail label="Web app">{COMMIT || 'Not a deployed build'}</Detail>
        <Detail label="Server">
          {data ? (data.commit ?? 'Not a deployed build') : error ? 'Unknown' : 'Loading…'}
        </Detail>
      </dl>
      {COMMIT && data?.commit && data.commit !== COMMIT && (
        <p className="mt-3 text-muted text-sm">They differ. Reload the page to get the version of the server.</p>
      )}
    </Panel>
  )
}

export function Settings() {
  return (
    <div className="space-y-4">
      <TrustLists />
      <Panel>
        <h3 className="font-semibold">Wallet provider certificate</h3>
        <p className="mt-1 text-muted text-sm">
          Some issuers only accept wallets with an attestation. This server attests its own wallets, so such an issuer
          has to trust this certificate first.
        </p>
        <a
          href="/api/wallet-provider/certificate.pem"
          download="test-wallet-provider.pem"
          className="mt-3 inline-flex min-h-11 items-center gap-2 font-semibold underline underline-offset-4"
        >
          <Download size={18} />
          Download certificate
        </a>
      </Panel>
      <Panel>
        <h3 className="font-semibold">On your other devices</h3>
        <p className="mt-1 text-muted text-sm">
          The Android app and the browser extension open wallet links and answer the Digital Credentials API.
        </p>
        <a
          href="/get"
          className="mt-3 inline-flex min-h-11 items-center gap-2 font-semibold underline underline-offset-4"
        >
          <MonitorSmartphone size={18} />
          Get the app and the extension
        </a>
      </Panel>
      <Panel>
        <h3 className="font-semibold">For testing only</h3>
        <p className="mt-1 text-muted text-sm">
          The server keeps the keys of this wallet without protection. Don't add real credentials.
        </p>
      </Panel>
      <Version />
      <Button variant="secondary" onClick={() => auth.signOut()}>
        <LogOut size={18} />
        Sign out
      </Button>
    </div>
  )
}
