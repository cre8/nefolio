import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { displayOf, nextCheckIn, nextCheckTime, unwrap } from '@wallet/client'
import type { DeferredView } from '@wallet/core'
import { Clock } from 'lucide-react'
import { useState } from 'react'
import { api } from './api.ts'
import { Button, ErrorMessage, Panel } from './ui.tsx'

/** The credentials that issuers are still preparing. It asks for them again as long as it is shown. */
export function DeferredCredentials() {
  const queryClient = useQueryClient()
  const { data = [] } = useQuery({
    queryKey: ['credentials', 'deferred'],
    queryFn: async () => {
      const { deferred, changed } = await unwrap(api['deferred-credentials'].check.$post())
      if (changed) {
        queryClient.invalidateQueries({ queryKey: ['credentials'], exact: true })
        queryClient.invalidateQueries({ queryKey: ['history'] })
      }
      return deferred as DeferredView[]
    },
    refetchInterval: ({ state }) => nextCheckIn(state.data),
  })
  if (data.length === 0) return null
  return (
    <section aria-label="Not ready yet" className="mt-6 space-y-3">
      {data.map((deferred) => (
        <Deferred key={deferred.id} deferred={deferred} />
      ))}
    </section>
  )
}

function Deferred({ deferred }: { deferred: DeferredView }) {
  const queryClient = useQueryClient()
  const [confirming, setConfirming] = useState(false)
  const cancel = useMutation({
    mutationFn: () => unwrap(api['deferred-credentials'][':id'].$delete({ param: { id: deferred.id } })),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ['credentials'] }),
        queryClient.invalidateQueries({ queryKey: ['history'] }),
      ]),
  })
  const { name } = displayOf(deferred)
  const issuer = deferred.issuerName ?? new URL(deferred.credentialIssuer).host

  return (
    <Panel>
      <div className="flex gap-3">
        <Clock size={24} className="shrink-0 text-muted" />
        <div className="min-w-0">
          <h3 className="font-semibold">{deferred.renewal ? `New version of ${name}` : name}</h3>
          <p className="text-sm">{issuer} is still preparing it.</p>
          <p className="text-muted text-sm">{nextCheckTime(deferred)}</p>
        </div>
      </div>
      <ErrorMessage error={cancel.error} />
      <div className="mt-3 flex gap-3">
        {confirming ? (
          <>
            <Button variant="secondary" onClick={() => setConfirming(false)} disabled={cancel.isPending}>
              Keep waiting
            </Button>
            <Button variant="danger" onClick={() => cancel.mutate()} disabled={cancel.isPending}>
              Stop waiting
            </Button>
          </>
        ) : (
          <Button variant="secondary" onClick={() => setConfirming(true)}>
            Cancel
          </Button>
        )}
      </div>
    </Panel>
  )
}
