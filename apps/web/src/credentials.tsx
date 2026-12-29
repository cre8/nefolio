import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { CredentialView } from '@wallet/core'
import { ChevronDown, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { api, unwrap } from './api.ts'
import { CredentialCard } from './credential-card.tsx'
import { FORMAT_NAMES } from './format.ts'
import { Button, Claims, ErrorMessage, Panel, Sheet } from './ui.tsx'

export function Credentials() {
  const [openId, setOpenId] = useState<string>()
  const { data, error, isPending } = useQuery({
    queryKey: ['credentials'],
    queryFn: () => unwrap(api.credentials.$get()) as Promise<CredentialView[]>,
  })
  const open = data?.find(({ id }) => id === openId)

  if (isPending) return <div className="aspect-[1.586] animate-pulse rounded-2xl bg-line" />
  if (error) return <ErrorMessage error={error} />
  if (data.length === 0) {
    return (
      <div className="flex aspect-[1.586] flex-col items-center justify-center gap-1 rounded-2xl border-2 border-line border-dashed p-6 text-center">
        <p className="font-semibold text-lg">No credentials yet</p>
        <p className="text-balance text-muted">Scan the QR code of an issuer to add your first one.</p>
      </div>
    )
  }

  return (
    <>
      {/* Stacked like cards in a wallet: the top of each one stays visible */}
      <ul>
        {data.map((credential) => (
          <li key={credential.id} className="not-first:-mt-[44%]">
            <button
              type="button"
              aria-label={`${credential.name}, ${FORMAT_NAMES[credential.format]}`}
              onClick={() => setOpenId(credential.id)}
              className="block w-full rounded-2xl transition-transform hover:-translate-y-1.5 focus-visible:-translate-y-1.5"
            >
              <CredentialCard {...credential} issuer={credential.credentialIssuer} />
            </button>
          </li>
        ))}
      </ul>
      {open && <CredentialSheet credential={open} onClose={() => setOpenId(undefined)} />}
    </>
  )
}

function CredentialSheet({ credential, onClose }: { credential: CredentialView; onClose: () => void }) {
  const queryClient = useQueryClient()
  const [confirming, setConfirming] = useState(false)
  const remove = useMutation({
    mutationFn: () => unwrap(api.credentials[':id'].$delete({ param: { id: credential.id } })),
    onSuccess: () => {
      onClose()
      return queryClient.invalidateQueries({ queryKey: ['credentials'] })
    },
  })

  return (
    <Sheet
      title={credential.name}
      onClose={onClose}
      busy={remove.isPending}
      footer={
        confirming && (
          <div className="space-y-3">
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
      <CredentialCard {...credential} issuer={credential.credentialIssuer} />
      <ErrorMessage error={remove.error} />
      <Panel>
        <Claims format={credential.format} claims={credential.claims} />
      </Panel>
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
              ['Unused copies', credential.unusedCopies],
              ['Added', new Date(credential.createdAt).toLocaleString('en-GB')],
            ].map(([label, value]) => (
              <div key={label}>
                <dt className="text-muted">{label}</dt>
                <dd className="break-all font-medium">{value}</dd>
              </div>
            ))}
          </dl>
          <pre className="mt-4 max-h-72 overflow-auto rounded-xl bg-ground p-3 text-xs">
            {JSON.stringify(credential.claims, (_, value) => shorten(value), 2)}
          </pre>
        </details>
      </Panel>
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
