import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  type CredentialStatus,
  type CredentialView,
  checkedStatus,
  displayOf,
  EMPTY_REVOKED,
  FORMAT_NAMES,
  type Problem,
  problemOf,
  STATUS_NAMES,
  takeDueForRenewal,
  unwrap,
} from '@wallet/client'
import ChevronDown from 'lucide-react-native/icons/chevron-down'
import RefreshCw from 'lucide-react-native/icons/refresh-cw'
import Trash2 from 'lucide-react-native/icons/trash-2'
import { useEffect, useState } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
import { api } from './api.ts'
import { CARD_HEADER, StoredCredentialCard } from './credential-card.tsx'
import { refreshWallet, useCredentialList } from './credential-list.ts'
import { CredentialUses } from './history.tsx'
import { useSettings } from './own-setup.tsx'
import { RequestError } from './protocol-log.tsx'
import { useRevokedAt } from './revoke-wallet.tsx'
import { useColors } from './theme.ts'
import { Button, Claims, ErrorMessage, Panel, ProblemMessage, Row, Sheet, Text, UnboundMessage } from './ui.tsx'

const STATUSES_KEY = ['credentials', 'statuses']

/**
 * What the issuers say. The server has to ask them now and then, so the credentials don't wait for it. It also renders
 * again every minute, for credentials that expire.
 */
const useStatuses = ({ enabled = true } = {}) =>
  useQuery({
    enabled,
    queryKey: STATUSES_KEY,
    queryFn: () => unwrap(api.credentials.statuses.$get()) as Promise<Record<string, CredentialStatus>>,
    refetchInterval: 60_000,
    notifyOnChangeProps: ['data', 'dataUpdatedAt'],
  })

/** What is wrong with the credentials in the wallet, by their id. */
export function useProblems(): (id: string) => Problem | undefined {
  const { data: credentials = [] } = useCredentialList()
  const { data: statuses = {} } = useStatuses()
  return (id) => problemOf(credentials.find((credential) => credential.id === id)?.validUntil, statuses[id])
}

/** Renews credentials that need it, when their issuer allows that. The user can still do it when this fails. */
function useAutomaticRenewal(credentials: CredentialView[] = []) {
  const queryClient = useQueryClient()
  useEffect(() => {
    const due = takeDueForRenewal(credentials)
    if (due.length === 0) return
    const renew = async () => {
      // One after the other, as credentials of the same offer can share a refresh token that can be used once
      for (const { id } of due) {
        await unwrap(api.credentials[':id'].renew.$post({ param: { id } })).catch((error) =>
          console.warn('Not renewed:', error)
        )
      }
      await refreshWallet(queryClient)
    }
    renew()
  }, [credentials, queryClient])
}

export function Credentials() {
  const colors = useColors()
  const [openId, setOpenId] = useState<string>()
  const { data, error, isPending } = useCredentialList()
  const problem = useProblems()
  const settings = useSettings()
  const revokedAt = useRevokedAt()
  // Not before it is known whether the wallet can still renew them
  useAutomaticRenewal(settings.isPending || revokedAt ? undefined : data)
  const open = data?.find(({ id }) => id === openId)

  if (isPending) return <View style={[styles.placeholder, { backgroundColor: colors.line }]} />
  // Cards that were loaded before stay, as the next try can work. But not when this device was signed out
  if (!data || error?.cause === 'unauthorized') return <ErrorMessage error={error} />
  if (data.length === 0) {
    return (
      <View style={[styles.placeholder, styles.empty, { borderColor: colors.line }]}>
        <Text size="lg" weight="600">
          No credentials yet
        </Text>
        <Text color="muted" center>
          {revokedAt ? EMPTY_REVOKED : 'Scan the QR code of an issuer, or tap + to pick your first one.'}
        </Text>
      </View>
    )
  }

  return (
    <View>
      {/* Stacked like cards in a wallet: the top of each one stays visible */}
      {data.map((credential, index) => (
        <Pressable
          key={credential.id}
          accessibilityRole="button"
          accessibilityLabel={`${displayOf(credential).name}, ${FORMAT_NAMES[credential.format]}`}
          onPress={() => setOpenId(credential.id)}
          style={index < data.length - 1 && { height: CARD_HEADER }}
        >
          <StoredCredentialCard credential={credential} problem={problem(credential.id)} />
        </Pressable>
      ))}
      {open && <CredentialSheet credential={open} problem={problem(open.id)} onClose={() => setOpenId(undefined)} />}
    </View>
  )
}

function CredentialSheet(props: { credential: CredentialView; problem?: Problem; onClose: () => void }) {
  const { credential, problem, onClose } = props
  const { name, description } = displayOf(credential)
  const colors = useColors()
  const queryClient = useQueryClient()
  const renewable = !useRevokedAt() && credential.renewable
  const [confirming, setConfirming] = useState(false)
  const [details, setDetails] = useState(false)
  const remove = useMutation({
    mutationFn: () => unwrap(api.credentials[':id'].$delete({ param: { id: credential.id } })),
    onSuccess: () => {
      onClose()
      return refreshWallet(queryClient)
    },
  })

  const renew = useMutation({
    mutationFn: () => unwrap(api.credentials[':id'].renew.$post({ param: { id: credential.id } })),
    onSettled: () => refreshWallet(queryClient),
  })

  // The server keeps the lists of the issuers for some minutes, which is long for someone who tests them. The overview
  // already fetches the statuses
  const { data: statuses = {} } = useStatuses({ enabled: false })
  const checkStatus = useMutation({
    mutationFn: async () => {
      const response = await unwrap(api.credentials[':id'].status.check.$post({ param: { id: credential.id } }))
      return { status: (response as { status: CredentialStatus | null }).status, at: Date.now() }
    },
    onSuccess: ({ status }) => {
      // What is known from before still counts when the list can't be read now
      if (!status || status === 'unknown') return
      queryClient.setQueryData<Record<string, CredentialStatus>>(STATUSES_KEY, (all) => ({
        ...all,
        [credential.id]: status,
      }))
    },
  })
  const status = checkStatus.data?.status === 'unknown' ? 'unknown' : statuses[credential.id]

  return (
    <Sheet
      title={name}
      onClose={onClose}
      busy={remove.isPending || renew.isPending}
      footer={
        confirming && (
          <>
            <RequestError error={remove.error} />
            <Text weight="500" center>
              Delete this credential? You can't undo this.
            </Text>
            <Row>
              <Button variant="secondary" onPress={() => setConfirming(false)} disabled={remove.isPending}>
                Keep
              </Button>
              <Button variant="danger" onPress={() => remove.mutate()} disabled={remove.isPending}>
                Delete
              </Button>
            </Row>
          </>
        )
      }
    >
      <StoredCredentialCard credential={credential} problem={problem} />
      {description && <Text color="muted">{description}</Text>}
      <ProblemMessage problem={problem} />
      <UnboundMessage unbound={credential.unbound} />
      <Panel>
        <Claims format={credential.format} claims={credential.claims} labels={credential.claimLabels} />
      </Panel>
      <CredentialUses credentialId={credential.id} />
      <Panel>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: details }}
          onPress={() => setDetails(!details)}
          style={styles.summary}
        >
          <Text weight="600">Technical details</Text>
          <ChevronDown size={20} color={colors.ink} style={details && { transform: [{ rotate: '180deg' }] }} />
        </Pressable>
        {details &&
          [
            ['Format', FORMAT_NAMES[credential.format]],
            [credential.format === 'mso_mdoc' ? 'Doctype' : 'Type (vct)', credential.type],
            ['Issuer', credential.credentialIssuer],
            [credential.trust.trusted ? 'Trusted issuer' : 'Issuer not verified', credential.trust.reason],
            ['Unused copies', credential.unbound ? 'One, used every time' : credential.unusedCopies],
            [
              'Valid until',
              credential.validUntil ? new Date(credential.validUntil).toLocaleString('en-GB') : 'No limit',
            ],
            ['Added', new Date(credential.createdAt).toLocaleString('en-GB')],
            ['Renewed', credential.renewedAt ? new Date(credential.renewedAt).toLocaleString('en-GB') : 'Never'],
            ['Can be renewed', renewable ? 'Yes' : 'No'],
            ...(status ? [['Status', STATUS_NAMES[status]]] : []),
          ].map(([label, value]) => (
            <View key={label}>
              <Text size="sm" color="muted">
                {label}
              </Text>
              <Text size="sm" weight="500" selectable>
                {value}
              </Text>
            </View>
          ))}
        {details && status && (
          <Row>
            <Button variant="secondary" onPress={() => checkStatus.mutate()} disabled={checkStatus.isPending}>
              {checkStatus.isPending ? 'Checking…' : 'Check the status now'}
            </Button>
          </Row>
        )}
        {/* Next to the button, as the top of the sheet is out of sight here */}
        {details && status && (
          <Text size="sm" accessibilityLiveRegion="polite">
            {checkedStatus(checkStatus.data)}
          </Text>
        )}
        {details && <RequestError error={checkStatus.error} />}
      </Panel>
      <RequestError error={renew.error} />
      {!confirming && renewable && (
        <Row>
          <Button variant="secondary" icon={RefreshCw} onPress={() => renew.mutate()} disabled={renew.isPending}>
            {renew.isPending ? 'Renewing…' : 'Renew'}
          </Button>
        </Row>
      )}
      {!confirming && (
        <Row>
          <Button variant="secondary" icon={Trash2} onPress={() => setConfirming(true)}>
            Delete credential
          </Button>
        </Row>
      )}
    </Sheet>
  )
}

const styles = StyleSheet.create({
  placeholder: { aspectRatio: 1.586, borderRadius: 16 },
  empty: { alignItems: 'center', justifyContent: 'center', gap: 4, padding: 24, borderWidth: 2, borderStyle: 'dashed' },
  summary: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 28 },
})
