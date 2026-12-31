import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  AFTER_REVOCATION,
  NO_NEW_WALLET,
  REVOCATION_EFFECTS,
  REVOCATION_HINT,
  REVOKED_HINT,
  REVOKED_NOTICE,
  revokedSince,
  type SettingsView,
  unwrap,
  WALLET_REVOKED,
} from '@wallet/client'
import { Fingerprint, ShieldOff } from 'lucide-react'
import { useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { api } from './api.ts'
import { useSettings } from './own-settings.tsx'
import { confirm } from './passkeys.tsx'
import { useSignUpAllowed } from './sign-up.ts'
import { Button, ErrorMessage, Panel, Sheet } from './ui.tsx'

/** When the user revoked the wallet, if they did. */
export const useRevokedAt = () => useSettings().data?.revokedAt ?? undefined

/** On the overview, as the ways to add a credential are gone then. */
export function RevokedNotice() {
  const revokedAt = useRevokedAt()
  if (!revokedAt) return null
  return (
    <section aria-label={WALLET_REVOKED} className="mb-5 flex gap-3 rounded-2xl bg-warn p-4 text-on-warn text-sm">
      <ShieldOff size={20} className="shrink-0" />
      <div className="min-w-0">
        <h2 className="font-semibold">{WALLET_REVOKED}</h2>
        <p className="mt-1">{REVOKED_NOTICE}</p>
      </div>
    </section>
  )
}

export function RevokeWallet() {
  const { isPending } = useSettings()
  const revokedAt = useRevokedAt()
  const [open, setOpen] = useState(false)
  // Already here, so that the answer is there when the sheet opens
  const noNewWallet = useSignUpAllowed() === false
  const heading = useRef<HTMLHeadingElement>(null)
  const close = () => {
    // The browser gives the focus back to the button that opened the sheet, but that is gone once the wallet is revoked
    flushSync(() => setOpen(false))
    if (revokedAt) heading.current?.focus()
  }
  return (
    <Panel>
      <h3 ref={heading} tabIndex={-1} className="font-semibold">
        {revokedAt ? WALLET_REVOKED : 'Revoke this wallet'}
      </h3>
      {revokedAt ? (
        <>
          <p className="mt-1 font-medium text-sm">{revokedSince(revokedAt)}</p>
          <p className="mt-2 text-muted text-sm">{REVOKED_HINT}</p>
          <p className="mt-2 text-muted text-sm">{AFTER_REVOCATION}</p>
        </>
      ) : (
        <>
          <p className="mt-1 mb-4 text-muted text-sm">{REVOCATION_HINT}</p>
          <Button variant="secondary" disabled={isPending} onClick={() => setOpen(true)}>
            <ShieldOff size={18} />
            Revoke wallet
          </Button>
        </>
      )}
      {open && <RevokeSheet noNewWallet={noNewWallet} onClose={close} />}
    </Panel>
  )
}

function RevokeSheet({ noNewWallet, onClose }: { noNewWallet: boolean; onClose: () => void }) {
  const queryClient = useQueryClient()
  const knownRevokedAt = useRevokedAt()
  const revoke = useMutation({
    mutationFn: async () => {
      const confirmation = await confirm(await unwrap(api.wallet.revocation.$post()))
      return unwrap(api.wallet.revoke.$post({ json: { confirmation } }))
    },
    onSuccess: ({ revokedAt }) =>
      queryClient.setQueryData<SettingsView>(['settings'], (settings) => settings && { ...settings, revokedAt }),
    // Also after an error, as it can be revoked when only the answer got lost
    onSettled: () => void queryClient.invalidateQueries(),
  })

  // The settings know it when the answer got lost
  const revokedAt = revoke.data?.revokedAt ?? knownRevokedAt
  if (revokedAt) return <Revoked revokedAt={revokedAt} onClose={onClose} />
  return (
    <Sheet title="Revoke this wallet?" onClose={onClose} busy={revoke.isPending}>
      <Panel>
        <ul className="list-disc space-y-2 pl-5 text-sm">
          {REVOCATION_EFFECTS.map((effect) => (
            <li key={effect}>{effect}</li>
          ))}
        </ul>
      </Panel>
      {noNewWallet && <p className="rounded-2xl bg-warn p-4 text-on-warn text-sm">{NO_NEW_WALLET}</p>}
      <ErrorMessage error={revoke.error} />
      <Button variant="danger" disabled={revoke.isPending} onClick={() => revoke.mutate()}>
        <Fingerprint size={20} />
        {revoke.isPending ? 'One moment…' : 'Confirm and revoke'}
      </Button>
    </Sheet>
  )
}

const Revoked = ({ revokedAt, onClose }: { revokedAt: number; onClose: () => void }) => (
  <Sheet title="Wallet revoked" onClose={onClose} footer={<Button onClick={onClose}>Done</Button>}>
    <div className="flex flex-col items-center gap-4 py-6 text-center" role="status">
      <span className="grid size-20 animate-pop place-items-center rounded-full bg-warn text-on-warn">
        <ShieldOff size={40} />
      </span>
      <p className="font-medium">{revokedSince(revokedAt)}</p>
      <p className="text-balance text-muted">{AFTER_REVOCATION}</p>
    </div>
  </Sheet>
)
