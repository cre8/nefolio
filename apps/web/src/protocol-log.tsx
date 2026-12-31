import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  describeLog,
  type FailedRequest,
  hasFullLog,
  type LogStepView,
  logHint,
  logIdOf,
  mistakeOf,
  SHOW_FULL_LOG,
  type StoredLogPart,
  unwrap,
} from '@wallet/client'
import { ChevronDown, CircleAlert, Download, ListTree, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { api } from './api.ts'
import { MistakeOutcome } from './mistake.tsx'
import { Button, ErrorMessage, LinkButton, Panel, Sheet } from './ui.tsx'

/** Requests that failed before they got an entry in the history. */
export const useFailedRequests = () =>
  useQuery({
    queryKey: ['history', 'failed'],
    queryFn: () => unwrap(api['protocol-logs'].$get()) as Promise<FailedRequest[]>,
  })

/** What the wallet exchanged with an issuer or a verifier, for those who develop one. */
export function LogSheet(props: {
  id: string
  /** Set when nothing else has it, so that it can be removed here. */
  removable?: boolean
  onClose: () => void
}) {
  const { id, removable, onClose } = props
  const queryClient = useQueryClient()
  const [full, setFull] = useState(false)
  const { data, error } = useQuery({
    queryKey: ['protocol-log', id, full],
    queryFn: () =>
      unwrap(api['protocol-logs'][':id'].$get({ param: { id }, query: { full: full ? 'true' : 'false' } })) as Promise<
        StoredLogPart[]
      >,
    placeholderData: keepPreviousData,
    // Secrets don't stay in memory once it is closed
    gcTime: full ? 0 : undefined,
  })
  // Also when it could not be loaded, to get back to the other one
  const isFull = full || hasFullLog(data)
  const remove = useMutation({
    mutationFn: () => unwrap(api['protocol-logs'][':id'].$delete({ param: { id } })),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['history'] })
      onClose()
    },
  })

  return (
    <Sheet title="Protocol log" onClose={onClose} busy={remove.isPending}>
      <ErrorMessage error={error ?? remove.error} />
      {data && <p className="text-muted text-sm">{logHint(data)}</p>}
      {isFull && (
        <label className="flex min-h-11 items-center gap-3">
          <input
            type="checkbox"
            className="size-5 shrink-0 accent-action"
            checked={full}
            onChange={(event) => setFull(event.target.checked)}
          />
          {SHOW_FULL_LOG}
        </label>
      )}
      {data &&
        describeLog(data).map(({ title, time, setup, mistake, steps }, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: steps are only added at the end
          <Panel key={index}>
            <div className="flex items-baseline justify-between gap-3">
              <h3 className="font-semibold">{title}</h3>
              <span className="shrink-0 text-muted text-sm">{time}</span>
            </div>
            {setup && <p className="mt-1 break-words text-muted text-sm">{setup}</p>}
            {mistake && (
              <div className="mt-2">
                <MistakeOutcome mistake={mistake} />
              </div>
            )}
            <ol className="mt-1 divide-y divide-line">
              {steps.map((step, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: they don't change
                <li key={index}>
                  <Step step={step} />
                </li>
              ))}
            </ol>
          </Panel>
        ))}
      {data && data.length > 0 && (
        <LinkButton variant="secondary" href={`/api/protocol-logs/${encodeURIComponent(id)}/export`} download>
          <Download size={18} />
          {isFull ? 'Export without secrets and my data' : 'Export as JSON'}
        </LinkButton>
      )}
      {isFull && (
        <LinkButton variant="secondary" href={`/api/protocol-logs/${encodeURIComponent(id)}/export?full=true`} download>
          <Download size={18} />
          Export with secrets and my data
        </LinkButton>
      )}
      {removable && (
        <Button variant="secondary" onClick={() => remove.mutate()} disabled={remove.isPending}>
          <Trash2 size={18} />
          Remove from activity
        </Button>
      )}
    </Sheet>
  )
}

function Step({ step }: { step: LogStepView }) {
  const { title, detail, failed, sections } = step
  const summary = (
    <>
      {failed && <CircleAlert size={18} aria-label="Failed" className="mt-0.5 shrink-0 text-on-bad" />}
      <span className="min-w-0 flex-1">
        <span className={`block whitespace-pre-line break-words font-medium text-sm ${failed ? 'text-on-bad' : ''}`}>
          {title}
        </span>
        {detail && <span className="block break-words text-muted text-sm">{detail}</span>}
      </span>
    </>
  )
  if (sections.length === 0) return <div className="flex gap-2 py-3">{summary}</div>

  return (
    <details className="group">
      <summary className="flex min-h-11 cursor-pointer list-none gap-2 py-3">
        {summary}
        <ChevronDown size={18} className="mt-0.5 shrink-0 text-muted transition-transform group-open:rotate-180" />
      </summary>
      <div className="space-y-3 pb-3">
        {sections.map(({ title, content }) => (
          <div key={title}>
            <p className="mb-1 text-muted text-xs">{title}</p>
            <pre className="max-h-96 overflow-auto whitespace-pre-wrap rounded-xl bg-ground p-3 text-xs [overflow-wrap:anywhere]">
              {content}
            </pre>
          </div>
        ))}
      </div>
    </details>
  )
}

export function LogButton({ id }: { id: string }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button variant="secondary" onClick={() => setOpen(true)}>
        <ListTree size={18} />
        Protocol log
      </Button>
      {open && <LogSheet id={id} onClose={() => setOpen(false)} />}
    </>
  )
}

/** The error of a request, with what led to it. */
export function RequestError({ error }: { error: Error | null }) {
  const id = logIdOf(error)
  return (
    error && (
      <div className="space-y-3">
        <MistakeOutcome mistake={mistakeOf(error)} />
        <ErrorMessage error={error} />
        {id && <LogButton key={id} id={id} />}
      </div>
    )
  )
}
