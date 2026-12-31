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
  WALLET_REVOKED,
} from '@wallet/client'
import Fingerprint from 'lucide-react-native/icons/fingerprint-pattern'
import ShieldOff from 'lucide-react-native/icons/shield-off'
import { useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { revokeWallet } from './api.ts'
import { useSettings } from './own-setup.tsx'
import { useSignUpAllowed } from './sign-up.ts'
import { useColors } from './theme.ts'
import { Button, ErrorMessage, Notice, Panel, Row, Sheet, Text } from './ui.tsx'

/** When the user revoked the wallet, if they did. */
export const useRevokedAt = () => useSettings().data?.revokedAt ?? undefined

/** On the overview, as the button to add a credential is gone then. */
export function RevokedNotice() {
  const revokedAt = useRevokedAt()
  if (!revokedAt) return null
  return (
    <View style={styles.notice}>
      <Notice color="warn" icon={ShieldOff}>
        <Text size="sm" weight="600" color="onWarn">
          {WALLET_REVOKED}
        </Text>
        {`\n${REVOKED_NOTICE}`}
      </Notice>
    </View>
  )
}

export function RevokeWallet() {
  const { isPending } = useSettings()
  const revokedAt = useRevokedAt()
  const [open, setOpen] = useState(false)
  // Already here, so that the answer is there when the sheet opens
  const noNewWallet = useSignUpAllowed() === false
  return (
    <Panel>
      <Text weight="600">{revokedAt ? WALLET_REVOKED : 'Revoke this wallet'}</Text>
      {revokedAt ? (
        <>
          <Text size="sm" weight="500">
            {revokedSince(revokedAt)}
          </Text>
          <Text size="sm" color="muted">
            {REVOKED_HINT}
          </Text>
          <Text size="sm" color="muted">
            {AFTER_REVOCATION}
          </Text>
        </>
      ) : (
        <>
          <Text size="sm" color="muted">
            {REVOCATION_HINT}
          </Text>
          <Row>
            <Button variant="secondary" icon={ShieldOff} disabled={isPending} onPress={() => setOpen(true)}>
              Revoke wallet
            </Button>
          </Row>
        </>
      )}
      {open && <RevokeSheet noNewWallet={noNewWallet} onClose={() => setOpen(false)} />}
    </Panel>
  )
}

function RevokeSheet({ noNewWallet, onClose }: { noNewWallet: boolean; onClose: () => void }) {
  const queryClient = useQueryClient()
  const knownRevokedAt = useRevokedAt()
  const revoke = useMutation({
    mutationFn: revokeWallet,
    onSuccess: (revokedAt) =>
      queryClient.setQueryData<SettingsView>(['settings'], (settings) => settings && { ...settings, revokedAt }),
    // Also after an error, as it can be revoked when only the answer got lost
    onSettled: () => void queryClient.invalidateQueries(),
  })

  // The settings know it when the answer got lost
  const revokedAt = revoke.data ?? knownRevokedAt
  if (revokedAt) return <Revoked revokedAt={revokedAt} onClose={onClose} />
  return (
    <Sheet
      title="Revoke this wallet?"
      onClose={onClose}
      busy={revoke.isPending}
      footer={
        <>
          <ErrorMessage error={revoke.error} />
          <Row>
            <Button variant="danger" icon={Fingerprint} disabled={revoke.isPending} onPress={() => revoke.mutate()}>
              {revoke.isPending ? 'One moment…' : 'Confirm and revoke'}
            </Button>
          </Row>
        </>
      }
    >
      <Panel>
        {REVOCATION_EFFECTS.map((effect) => (
          <Text key={effect} size="sm">
            {effect}
          </Text>
        ))}
      </Panel>
      {noNewWallet && <Notice color="warn">{NO_NEW_WALLET}</Notice>}
    </Sheet>
  )
}

function Revoked({ revokedAt, onClose }: { revokedAt: number; onClose: () => void }) {
  const colors = useColors()
  return (
    <Sheet
      title="Wallet revoked"
      onClose={onClose}
      footer={
        <Row>
          <Button onPress={onClose}>Done</Button>
        </Row>
      }
    >
      <View style={styles.result} accessibilityLiveRegion="polite">
        <View style={[styles.icon, { backgroundColor: colors.warn }]}>
          <ShieldOff size={40} color={colors.onWarn} />
        </View>
        <Text weight="500" center>
          {revokedSince(revokedAt)}
        </Text>
        <Text color="muted" center>
          {AFTER_REVOCATION}
        </Text>
      </View>
    </Sheet>
  )
}

const styles = StyleSheet.create({
  notice: { marginBottom: 16 },
  result: { alignItems: 'center', gap: 16, paddingVertical: 24 },
  icon: { width: 80, height: 80, alignItems: 'center', justifyContent: 'center', borderRadius: 40 },
})
