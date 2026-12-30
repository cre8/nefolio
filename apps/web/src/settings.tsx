import { useQuery } from '@tanstack/react-query'
import { unwrap } from '@wallet/client'
import { Download, LogOut } from 'lucide-react'
import { api, auth } from './api.ts'
import { Button, ErrorMessage, Panel, Sheet } from './ui.tsx'

const ROLES = {
  pid: 'PID providers',
  attestation: 'Attestation providers',
  access: 'Access certificate authorities',
  registration: 'Registrars',
}

function TrustLists() {
  const { data, error } = useQuery({
    queryKey: ['trust-lists'],
    queryFn: () => unwrap(api['trust-lists'].$get()),
  })

  return (
    <Panel>
      <h3 className="font-semibold">Trust lists</h3>
      <p className="mt-1 text-muted text-sm">
        Issuers and verifiers are trusted when their certificate comes from one of these lists.
      </p>
      <ErrorMessage error={error} />
      {data?.length === 0 && <p className="mt-3 text-sm">None, so nobody is trusted.</p>}
      <ul className="mt-3 divide-y divide-line text-sm">
        {data?.map(({ url, list, error }) => (
          <li key={url} className="space-y-1 py-3 last:pb-0">
            <p className="font-medium">{list ? ROLES[list.role] : 'Not loaded'}</p>
            {list && (
              <p className="break-words text-muted">
                {list.operator}, valid until {new Date(list.nextUpdate).toLocaleDateString()}
              </p>
            )}
            {list && <p className="break-words">{list.entities.join(', ') || 'Nobody is on this list'}</p>}
            {error && <p className="break-words rounded-lg bg-warn px-3 py-2 text-on-warn">{error}</p>}
            <p className="break-all text-muted text-xs">{url}</p>
          </li>
        ))}
      </ul>
    </Panel>
  )
}

export function Settings({ onClose }: { onClose: () => void }) {
  return (
    <Sheet title="Settings" onClose={onClose}>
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
        <h3 className="font-semibold">For testing only</h3>
        <p className="mt-1 text-muted text-sm">
          The server keeps the keys of this wallet without protection. Don't add real credentials.
        </p>
      </Panel>
      <Button variant="secondary" onClick={() => auth.signOut()}>
        <LogOut size={18} />
        Sign out
      </Button>
    </Sheet>
  )
}
