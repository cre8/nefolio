import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { ApproveResult, OfferView, PresentationView, RequestView } from '@wallet/core'
import { BadgeCheck, Check, KeyRound } from 'lucide-react'
import { type FormEvent, useId, useState } from 'react'
import { api, unwrap } from './api.ts'
import { CredentialCard } from './credential-card.tsx'
import { Button, Claims, ErrorMessage, Field, INPUT, LinkButton, Panel, Party, Sheet } from './ui.tsx'

export function RequestSheet({ request, onClose }: { request: RequestView; onClose: () => void }) {
  const queryClient = useQueryClient()
  const formId = useId()
  const [txCode, setTxCode] = useState('')
  const [selection, setSelection] = useState<Record<string, string>>({})
  const param = { id: request.id }

  const approve = useMutation({
    mutationFn: () =>
      unwrap(
        api.requests[':id'].approve.$post({ param, json: { txCode: txCode || undefined, selection } })
      ) as Promise<ApproveResult>,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['credentials'] }),
  })
  const decline = useMutation({
    mutationFn: () => unwrap(api.requests[':id'].decline.$post({ param })),
    onSuccess: onClose,
  })
  const pending = approve.isPending || decline.isPending
  const isOffer = request.type === 'offer'

  if (approve.data) return <Result request={request} result={approve.data} onClose={onClose} />

  const submit = (event: FormEvent) => {
    event.preventDefault()
    approve.mutate()
  }

  return (
    <Sheet
      title={isOffer ? 'Add to your wallet?' : 'Share your data?'}
      onClose={onClose}
      busy={pending}
      footer={
        <div className="space-y-3">
          <ErrorMessage error={approve.error ?? decline.error} />
          <div className="flex gap-3">
            <Button variant="secondary" disabled={pending} onClick={() => decline.mutate()}>
              Decline
            </Button>
            {(isOffer || request.satisfiable) && (
              <Button type="submit" form={formId} disabled={pending}>
                {approve.isPending ? 'One moment…' : isOffer ? 'Add' : 'Share'}
              </Button>
            )}
          </div>
        </div>
      }
    >
      <form id={formId} onSubmit={submit} className="space-y-4">
        {isOffer ? (
          <Offer request={request} txCode={txCode} onTxCode={setTxCode} />
        ) : (
          <Presentation request={request} selection={selection} onSelect={setSelection} />
        )}
      </form>
    </Sheet>
  )
}

function Offer(props: { request: OfferView; txCode: string; onTxCode: (code: string) => void }) {
  const { request, txCode, onTxCode } = props
  const { wallet, keys } = request.attestations

  return (
    <>
      {request.credentials.map(({ configurationId, name, format }) => (
        <CredentialCard key={configurationId} name={name} format={format} issuer={request.issuer.identifier} />
      ))}
      {request.txCode && (
        <Panel>
          <Field label={request.txCode.description ?? 'Code you received from the issuer'}>
            <input
              className={`${INPUT} text-center font-semibold text-2xl tracking-[0.3em]`}
              value={txCode}
              onChange={(event) => onTxCode(event.target.value)}
              inputMode={request.txCode.inputMode}
              maxLength={request.txCode.length}
              autoComplete="one-time-code"
              required
            />
          </Field>
        </Panel>
      )}
      <Party label="Offered by" party={request.issuer} />
      {(wallet || keys) && (
        <Panel>
          <h3 className="font-semibold">The issuer will also receive</h3>
          <ul className="mt-2 space-y-2 text-sm">
            {wallet && (
              <li className="flex gap-3">
                <BadgeCheck size={20} className="shrink-0" />
                Wallet attestation: which wallet app you use
              </li>
            )}
            {keys && (
              <li className="flex gap-3">
                <KeyRound size={20} className="shrink-0" />
                Key attestation: how the keys of the credential are stored
              </li>
            )}
          </ul>
        </Panel>
      )}
    </>
  )
}

function Presentation(props: {
  request: PresentationView
  selection: Record<string, string>
  onSelect: (selection: Record<string, string>) => void
}) {
  const { request, selection, onSelect } = props

  return (
    <>
      <Party label="Requested by" party={request.verifier} />
      {!request.satisfiable && (
        <Panel>
          <p className="font-semibold">You don't have a matching credential</p>
          <p className="text-muted text-sm">Add the credential this verifier asks for, then open the request again.</p>
        </Panel>
      )}
      {request.queries.map(({ queryId, options }) => {
        const selected = options.find((option) => option.credentialId === selection[queryId]) ?? options[0]
        if (!selected) return null
        return (
          <Panel key={queryId}>
            {options.length > 1 ? (
              <Field label="Credential to use">
                <select
                  className={INPUT}
                  value={selected.credentialId}
                  onChange={(event) => onSelect({ ...selection, [queryId]: event.target.value })}
                >
                  {options.map(({ credentialId, name }, index) => (
                    <option key={credentialId} value={credentialId}>
                      {name} ({index + 1})
                    </option>
                  ))}
                </select>
              </Field>
            ) : (
              <h3 className="font-semibold">From {selected.name}</h3>
            )}
            <p className="mt-1 mb-4 text-muted text-sm">Only this will be shared:</p>
            <Claims format={selected.format} claims={selected.disclosedClaims} />
          </Panel>
        )
      })}
    </>
  )
}

function Result(props: { request: RequestView; result: ApproveResult; onClose: () => void }) {
  const { request, result, onClose } = props
  const party = request.type === 'offer' ? request.issuer : request.verifier
  const redirectUri = result.type === 'presentation' ? result.redirectUri : undefined

  return (
    <Sheet
      title={result.type === 'offer' ? 'Added' : 'Shared'}
      onClose={onClose}
      footer={
        <div className="flex gap-3">
          {redirectUri ? (
            <>
              <Button variant="secondary" onClick={onClose}>
                Done
              </Button>
              <LinkButton href={redirectUri}>Continue</LinkButton>
            </>
          ) : (
            <Button onClick={onClose}>Done</Button>
          )}
        </div>
      }
    >
      <div className="flex flex-col items-center gap-4 py-6 text-center" role="status">
        <span className="grid size-20 animate-pop place-items-center rounded-full bg-good text-on-good">
          <Check size={40} strokeWidth={2.5} />
        </span>
        <p className="text-balance text-lg">
          {result.type === 'offer'
            ? `${result.credentials.map(({ name }) => name).join(', ')} is now in your wallet.`
            : `${party.name ?? 'The verifier'} received your data.`}
        </p>
      </div>
    </Sheet>
  )
}
