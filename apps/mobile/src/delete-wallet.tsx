import { useMutation } from '@tanstack/react-query'
import { DELETION_EFFECTS, isSignedOut, passkeyHint, REVOKE_FIRST, SIGNED_OUT } from '@wallet/client'
import Fingerprint from 'lucide-react-native/icons/fingerprint-pattern'
import Trash2 from 'lucide-react-native/icons/trash-2'
import { useState } from 'react'
import { auth, deleteWallet } from './api.ts'
import { unregisterWallet } from './dc-api.ts'
import { reportError } from './monitoring.ts'
import { queryClient } from './query-client.ts'
import { useRevokedAt } from './revoke-wallet.tsx'
import { WALLET_URL } from './server.ts'
import { Button, ErrorMessage, Notice, Panel, Row, Sheet, Text } from './ui.tsx'

/** Whether a wallet was just deleted here, for the start page. */
export const lastDeletion = { done: false }

export function DeleteWallet() {
  const [open, setOpen] = useState(false)
  return (
    <Row>
      <Button variant="secondary" icon={Trash2} onPress={() => setOpen(true)}>
        Delete wallet
      </Button>
      {open && <DeleteSheet onClose={() => setOpen(false)} />}
    </Row>
  )
}

function DeleteSheet({ onClose }: { onClose: () => void }) {
  const revokedAt = useRevokedAt()
  /** The session is gone, so nothing here must keep the user in the wallet. */
  const leave = async () => {
    await unregisterWallet().catch(reportError)
    await auth.signOut().catch(() => {})
    auth.$store.notify('$sessionSignal')
  }
  const remove = useMutation({
    mutationFn: async () => {
      await deleteWallet()
      lastDeletion.done = true
      await leave()
    },
    // A part can be deleted already
    onError: (error) => !isSignedOut(error) && queryClient.invalidateQueries(),
  })

  if (isSignedOut(remove.error)) {
    return (
      <Sheet
        title="You are signed out"
        onClose={leave}
        footer={
          <Row>
            <Button onPress={leave}>Go to the start page</Button>
          </Row>
        }
      >
        <Text>{SIGNED_OUT}</Text>
      </Sheet>
    )
  }

  return (
    <Sheet
      title="Delete this wallet?"
      onClose={onClose}
      busy={remove.isPending}
      footer={
        <>
          <ErrorMessage error={remove.error} />
          <Row>
            <Button variant="danger" icon={Fingerprint} disabled={remove.isPending} onPress={() => remove.mutate()}>
              {remove.isPending ? 'One moment…' : 'Confirm and delete everything'}
            </Button>
          </Row>
        </>
      }
    >
      <Panel>
        {DELETION_EFFECTS.map((effect) => (
          <Text key={effect} size="sm">
            {effect}
          </Text>
        ))}
      </Panel>
      {!revokedAt && <Notice color="warn">{REVOKE_FIRST}</Notice>}
      <Text size="sm" color="muted">
        {passkeyHint(new URL(WALLET_URL).hostname)}
      </Text>
    </Sheet>
  )
}
