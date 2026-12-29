import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { ApproveResult, PresentationView, RequestView } from '@wallet/core'
import { type FormEvent, useState } from 'react'
import { api, unwrap } from './api.ts'
import { Button, Card, Claims, ErrorMessage, INPUT, Party } from './ui.tsx'

export function RequestScreen({ request, onClose }: { request: RequestView; onClose: () => void }) {
  const queryClient = useQueryClient()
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

  if (approve.data) return <Result result={approve.data} onClose={onClose} />

  const submit = (event: FormEvent) => {
    event.preventDefault()
    approve.mutate()
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      {request.type === 'offer' ? (
        <>
          <h2 className="font-semibold text-lg">Add to your wallet?</h2>
          <Party label="Offered by" party={request.issuer} />
          <Card>
            <ul className="list-inside list-disc">
              {request.credentials.map(({ configurationId, name }) => (
                <li key={configurationId}>{name}</li>
              ))}
            </ul>
            {request.txCode && (
              <label className="block space-y-1 text-sm">
                <span>{request.txCode.description ?? 'Code you received from the issuer'}</span>
                <input
                  className={INPUT}
                  value={txCode}
                  onChange={(event) => setTxCode(event.target.value)}
                  inputMode={request.txCode.inputMode}
                  maxLength={request.txCode.length}
                  autoComplete="one-time-code"
                  required
                />
              </label>
            )}
          </Card>
        </>
      ) : (
        <Presentation request={request} selection={selection} onSelect={setSelection} />
      )}

      <ErrorMessage error={approve.error ?? decline.error} />
      <div className="flex gap-3">
        {(request.type === 'offer' || request.satisfiable) && (
          <Button type="submit" disabled={pending}>
            {approve.isPending ? 'Please wait…' : request.type === 'offer' ? 'Add' : 'Share'}
          </Button>
        )}
        <Button variant="secondary" disabled={pending} onClick={() => decline.mutate()}>
          Decline
        </Button>
      </div>
    </form>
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
      <h2 className="font-semibold text-lg">Share your data?</h2>
      <Party label="Requested by" party={request.verifier} />
      {!request.satisfiable && <Card>You have no credential that matches this request.</Card>}
      {request.queries.map(({ queryId, options }) => {
        const selected = options.find((option) => option.credentialId === selection[queryId]) ?? options[0]
        if (!selected) return null
        return (
          <Card key={queryId}>
            {options.length > 1 ? (
              <label className="block space-y-1 text-sm">
                <span>Credential to use</span>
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
              </label>
            ) : (
              <h3 className="font-semibold">{selected.name}</h3>
            )}
            <p className="text-slate-600 text-sm">These claims will be shared:</p>
            <Claims format={selected.format} claims={selected.disclosedClaims} />
          </Card>
        )
      })}
    </>
  )
}

function Result({ result, onClose }: { result: ApproveResult; onClose: () => void }) {
  return (
    <Card>
      <h2 className="font-semibold text-lg">{result.type === 'offer' ? 'Added to your wallet' : 'Shared'}</h2>
      {result.type === 'presentation' && result.redirectUri && (
        <p>
          <a className="text-blue-700 underline" href={result.redirectUri}>
            Continue to the verifier
          </a>
        </p>
      )}
      <Button onClick={onClose}>Done</Button>
    </Card>
  )
}
