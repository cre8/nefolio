import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  type CredentialStatus,
  type CredentialView,
  displayOf,
  FORMAT_NAMES,
  type Problem,
  problemOf,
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
import { useColors } from './theme.ts'
import { Button, Claims, ErrorMessage, Panel, ProblemMessage, Row, Sheet, Text } from './ui.tsx'

export const useCredentialList = () =>
  useQuery({ queryKey: ['credentials'], queryFn: () => unwrap(api.credentials.$get()) as Promise<CredentialView[]> })

/** The names of the credentials in the wallet, by their id, in the language of the user. */
export function useCredentialNames(): (id: string) => string | undefined {
  const { data: credentials = [] } = useCredentialList()
  return (id) => {
    const credential = credentials.find((credential) => credential.id === id)
    return credential && displayOf(credential).name
  }
}

/** What is wrong with the credentials in the wallet, by their id. */
export function useProblems(): (id: string) => Problem | undefined {
  const { data: credentials = [] } = useCredentialList()
  // It has to ask the issuers, so the credentials don't wait for it. It also renders this again every minute, for
  // credentials that expire
  const { data: statuses = {} } = useQuery({
    queryKey: ['credentials', 'statuses'],
    queryFn: () => unwrap(api.credentials.statuses.$get()) as Promise<Record<string, CredentialStatus>>,
    refetchInterval: 60_000,
    notifyOnChangeProps: ['data', 'dataUpdatedAt'],
  })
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
      await queryClient.invalidateQueries({ queryKey: ['credentials'] })
    }
    renew()
  }, [credentials, queryClient])
}

export function Credentials() {
  const colors = useColors()
  const [openId, setOpenId] = useState<string>()
  const { data, error, isPending } = useCredentialList()
  const problem = useProblems()
  useAutomaticRenewal(data)
  const open = data?.find(({ id }) => id === openId)

  if (isPending) return <View style={[styles.placeholder, { backgroundColor: colors.line }]} />
  if (error) return <ErrorMessage error={error} />
  if (data.length === 0) {
    return (
      <View style={[styles.placeholder, styles.empty, { borderColor: colors.line }]}>
        <Text size="lg" weight="600">
          No credentials yet
        </Text>
        <Text color="muted" center>
          Scan the QR code of an issuer to add your first one.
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
  const [confirming, setConfirming] = useState(false)
  const [details, setDetails] = useState(false)
  const remove = useMutation({
    mutationFn: () => unwrap(api.credentials[':id'].$delete({ param: { id: credential.id } })),
    onSuccess: () => {
      onClose()
      return queryClient.invalidateQueries({ queryKey: ['credentials'] })
    },
  })

  const renew = useMutation({
    mutationFn: () => unwrap(api.credentials[':id'].renew.$post({ param: { id: credential.id } })),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['credentials'] }),
  })

  return (
    <Sheet
      title={name}
      onClose={onClose}
      busy={remove.isPending || renew.isPending}
      footer={
        confirming && (
          <>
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
      <ErrorMessage error={remove.error ?? renew.error} />
      <Panel>
        <Claims format={credential.format} claims={credential.claims} labels={credential.claimLabels} />
      </Panel>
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
            ['Unused copies', credential.unusedCopies],
            [
              'Valid until',
              credential.validUntil ? new Date(credential.validUntil).toLocaleString('en-GB') : 'No limit',
            ],
            ['Added', new Date(credential.createdAt).toLocaleString('en-GB')],
            ['Renewed', credential.renewedAt ? new Date(credential.renewedAt).toLocaleString('en-GB') : 'Never'],
            ['Can be renewed', credential.renewable ? 'Yes' : 'No'],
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
      </Panel>
      {!confirming && credential.renewable && (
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
