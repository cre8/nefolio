import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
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
import type { CredentialStatus, CredentialView } from '@wallet/core'
import { ChevronDown, RefreshCw, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from './api.ts'
import { StoredCredentialCard } from './credential-card.tsx'
import { refreshWallet, useCredentialList } from './credential-list.ts'
import { CredentialUses } from './history.tsx'
import { useSettings } from './own-settings.tsx'
import { RequestError } from './protocol-log.tsx'
import { useRevokedAt } from './revoke-wallet.tsx'
import { Button, Claims, ErrorMessage, Panel, ProblemMessage, Sheet, UnboundMessage } from './ui.tsx'

// Under the key of the credentials, so it is also fetched again when those change
const STATUSES_KEY = ['credentials', 'statuses']

/** What the issuers say. The server has to ask them now and then, so the credentials don't wait for it. */
const useStatuses = ({ enabled = true } = {}) =>
  useQuery({
    enabled,
    queryKey: STATUSES_KEY,
    queryFn: () => unwrap(api.credentials.statuses.$get()) as Promise<Record<string, CredentialStatus>>,
    refetchInterval: 60_000,
  })

/** What is wrong with the credentials in the wallet, by their id. */
export function useProblems(): (id: string) => Problem | undefined {
  const { data: credentials = [] } = useCredentialList()
  const { data: statuses = {} } = useStatuses()
  const [, render] = useState(0)
  const next = Math.min(...credentials.map(({ validUntil = 0 }) => validUntil).filter((time) => time > Date.now()))
  useEffect(() => {
    // A timer can't wait for longer than 24 days, and would then fire at once
    const wait = next - Date.now()
    if (wait > 2 ** 31 - 1) return
    const timer = setTimeout(() => render((count) => count + 1), wait + 500)
    return () => clearTimeout(timer)
  }, [next])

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
  const [openId, setOpenId] = useState<string>()
  const { data, error, isPending } = useCredentialList()
  const problem = useProblems()
  const settings = useSettings()
  const revokedAt = useRevokedAt()
  // Not before it is known whether the wallet can still renew them
  useAutomaticRenewal(settings.isPending || revokedAt ? undefined : data)
  const open = data?.find(({ id }) => id === openId)

  if (isPending) return <div className="aspect-[1.586] animate-pulse rounded-2xl bg-line" />
  // Cards that were loaded before stay, as the next try can work. But not when this device was signed out
  if (!data || error?.cause === 'unauthorized') return <ErrorMessage error={error} />
  if (data.length === 0) {
    return (
      <div className="flex aspect-[1.586] flex-col items-center justify-center gap-1 rounded-2xl border-2 border-line border-dashed p-6 text-center">
        <p className="font-semibold text-lg">No credentials yet</p>
        <p className="text-balance text-muted">
          {revokedAt ? EMPTY_REVOKED : 'Scan the QR code of an issuer, or tap + to pick your first one.'}
        </p>
      </div>
    )
  }

  return (
    <>
      {/* Stacked like cards in a wallet: the top of each one stays visible */}
      <ul>
        {data.map((credential) => (
          <li key={credential.id} className="not-last:h-18">
            <button
              type="button"
              aria-label={`${displayOf(credential).name}, ${FORMAT_NAMES[credential.format]}`}
              onClick={() => setOpenId(credential.id)}
              className="block w-full rounded-2xl transition-transform hover:-translate-y-1.5 focus-visible:-translate-y-1.5"
            >
              <StoredCredentialCard credential={credential} problem={problem(credential.id)} />
            </button>
          </li>
        ))}
      </ul>
      {open && <CredentialSheet credential={open} problem={problem(open.id)} onClose={() => setOpenId(undefined)} />}
    </>
  )
}

function CredentialSheet(props: { credential: CredentialView; problem?: Problem; onClose: () => void }) {
  const { credential, problem, onClose } = props
  const { name, description } = displayOf(credential)
  const queryClient = useQueryClient()
  const renewable = !useRevokedAt() && credential.renewable
  const [confirming, setConfirming] = useState(false)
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
          <div className="space-y-3">
            <RequestError error={remove.error} />
            <p className="text-center font-medium">Delete this credential? You can't undo this.</p>
            <div className="flex gap-3">
              <Button variant="secondary" onClick={() => setConfirming(false)} disabled={remove.isPending}>
                Keep
              </Button>
              <Button variant="danger" onClick={() => remove.mutate()} disabled={remove.isPending}>
                Delete
              </Button>
            </div>
          </div>
        )
      }
    >
      <StoredCredentialCard credential={credential} problem={problem} />
      {description && <p className="text-muted">{description}</p>}
      <ProblemMessage problem={problem} />
      <UnboundMessage unbound={credential.unbound} />
      <Panel>
        <Claims format={credential.format} claims={credential.claims} labels={credential.claimLabels} />
      </Panel>
      <CredentialUses credentialId={credential.id} />
      <Panel>
        <details className="group">
          <summary className="flex cursor-pointer list-none items-center justify-between font-semibold">
            Technical details
            <ChevronDown size={20} className="transition-transform group-open:rotate-180" />
          </summary>
          <dl className="mt-4 space-y-3 text-sm">
            {[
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
              <div key={label}>
                <dt className="text-muted">{label}</dt>
                <dd className="break-all font-medium">{value}</dd>
              </div>
            ))}
          </dl>
          {status && (
            <div className="mt-4 space-y-3">
              {/* Next to the button, as the top of the sheet can be out of sight here */}
              <RequestError error={checkStatus.error} />
              <p role="status" className={checkStatus.data ? 'text-sm' : 'sr-only'}>
                {checkedStatus(checkStatus.data)}
              </p>
              <Button variant="secondary" onClick={() => checkStatus.mutate()} disabled={checkStatus.isPending}>
                {checkStatus.isPending ? 'Checking…' : 'Check the status now'}
              </Button>
            </div>
          )}
          <pre className="mt-4 max-h-72 overflow-auto rounded-xl bg-ground p-3 text-xs">
            {JSON.stringify(credential.claims, (_, value) => shorten(value), 2)}
          </pre>
        </details>
      </Panel>
      <RequestError error={renew.error} />
      {!confirming && renewable && (
        <Button variant="secondary" onClick={() => renew.mutate()} disabled={renew.isPending}>
          <RefreshCw size={18} className={renew.isPending ? 'animate-spin' : ''} />
          {renew.isPending ? 'Renewing…' : 'Renew'}
        </Button>
      )}
      {!confirming && (
        <Button variant="secondary" onClick={() => setConfirming(true)}>
          <Trash2 size={18} />
          Delete credential
        </Button>
      )}
    </Sheet>
  )
}

/** Images would fill the screen. */
const shorten = (value: unknown) =>
  typeof value === 'string' && value.length > 200 ? `${value.slice(0, 60)}… (${value.length} characters)` : value
