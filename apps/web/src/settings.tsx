import { Download, LogOut } from 'lucide-react'
import { auth } from './api.ts'
import { Button, Panel, Sheet } from './ui.tsx'

export function Settings({ onClose }: { onClose: () => void }) {
  return (
    <Sheet title="Settings" onClose={onClose}>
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
