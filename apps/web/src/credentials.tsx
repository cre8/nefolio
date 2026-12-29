import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { CredentialView } from '@wallet/core'
import { api, unwrap } from './api.ts'
import { Button, Card, Claims, ErrorMessage } from './ui.tsx'

export function Credentials() {
  const { data, error, isPending } = useQuery({
    queryKey: ['credentials'],
    queryFn: () => unwrap(api.credentials.$get()) as Promise<CredentialView[]>,
  })

  return (
    <div className="space-y-3">
      <h2 className="font-semibold">Credentials</h2>
      {isPending && <p>Loading…</p>}
      <ErrorMessage error={error} />
      {data?.length === 0 && <p className="text-slate-600">None yet. Scan or paste a credential offer to add one.</p>}
      {data?.map((credential) => (
        <Credential key={credential.id} credential={credential} />
      ))}
    </div>
  )
}

function Credential({ credential }: { credential: CredentialView }) {
  const queryClient = useQueryClient()
  const remove = useMutation({
    mutationFn: () => unwrap(api.credentials[':id'].$delete({ param: { id: credential.id } })),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['credentials'] }),
  })

  return (
    <Card>
      <h3 className="font-semibold text-lg">{credential.name}</h3>
      <p className="break-all text-slate-600 text-sm">{credential.credentialIssuer}</p>
      <p className="break-all text-slate-600 text-sm">
        {credential.format === 'mso_mdoc' ? 'mdoc' : 'SD-JWT VC'} · {credential.type}
      </p>
      <Claims format={credential.format} claims={credential.claims} />
      <p className="text-slate-600 text-sm">
        {credential.trust.trusted ? 'Trusted issuer' : 'Issuer not verified'} · {credential.unusedCopies} unused copies
      </p>
      <Button
        variant="secondary"
        disabled={remove.isPending}
        onClick={() => confirm(`Delete ${credential.name}?`) && remove.mutate()}
      >
        Delete
      </Button>
      <ErrorMessage error={remove.error} />
    </Card>
  )
}
