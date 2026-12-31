import { useMutation, useQueryClient } from '@tanstack/react-query'
import { DELETION_EFFECTS, isSignedOut, passkeyHint, REVOKE_FIRST, SIGNED_OUT, unwrap } from '@wallet/client'
import { Fingerprint, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { api, auth } from './api.ts'
import { signOut } from './notifications.tsx'
import { confirm } from './passkeys.tsx'
import { useRevokedAt } from './revoke-wallet.tsx'
import { Button, ErrorMessage, Panel, Sheet, Warning } from './ui.tsx'

/** Whether a wallet was just deleted here, for the start page. */
export const lastDeletion = { done: false }

export function DeleteWallet() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button variant="secondary" onClick={() => setOpen(true)}>
        <Trash2 size={18} />
        Delete wallet
      </Button>
      {open && <DeleteSheet onClose={() => setOpen(false)} />}
    </>
  )
}

function DeleteSheet({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient()
  const revokedAt = useRevokedAt()
  /** The session is gone already. This removes its cookie, and shows the start page. */
  const leave = async () => {
    await signOut().catch(() => {})
    auth.$store.notify('$sessionSignal')
    queryClient.clear()
  }
  const remove = useMutation({
    mutationFn: async () => {
      const options = await unwrap(api.wallet.deletion.$post())
      const confirmation = await confirm(options)
      await unwrap<unknown>(api.wallet.delete.$post({ json: { confirmation } }))
      lastDeletion.done = true
      await forgetPasskeys(options)
      await leave()
    },
    // A part can be deleted already
    onError: (error) => !isSignedOut(error) && queryClient.invalidateQueries(),
  })

  if (isSignedOut(remove.error)) {
    return (
      <Sheet title="You are signed out" onClose={leave}>
        <p>{SIGNED_OUT}</p>
        <Button onClick={leave}>Go to the start page</Button>
      </Sheet>
    )
  }

  return (
    <Sheet title="Delete this wallet?" onClose={onClose} busy={remove.isPending}>
      <Panel>
        <ul className="list-disc space-y-2 pl-5 text-sm">
          {DELETION_EFFECTS.map((effect) => (
            <li key={effect}>{effect}</li>
          ))}
        </ul>
      </Panel>
      {!revokedAt && <Warning>{REVOKE_FIRST}</Warning>}
      <p className="text-muted text-sm">{passkeyHint(window.location.hostname)}</p>
      <ErrorMessage error={remove.error} />
      <Button variant="danger" disabled={remove.isPending} onClick={() => remove.mutate()}>
        <Fingerprint size={20} />
        {remove.isPending ? 'One moment…' : 'Confirm and delete everything'}
      </Button>
    </Sheet>
  )
}

/** Not every browser has it yet, and TypeScript neither. */
interface PasskeySignals {
  signalUnknownCredential?: (options: { rpId: string; credentialId: string }) => Promise<void>
}

/** Tells the password managers that these no longer open anything, so that they can remove them. */
async function forgetPasskeys({ rpId, allowCredentials = [] }: Parameters<typeof confirm>[0]): Promise<void> {
  const signals = PublicKeyCredential as unknown as PasskeySignals
  await Promise.allSettled(
    allowCredentials.map(async ({ id }) =>
      signals.signalUnknownCredential?.({ rpId: rpId ?? window.location.hostname, credentialId: id })
    )
  )
}
