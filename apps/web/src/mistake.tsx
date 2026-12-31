import { describeMistake, MISTAKES_HINT, MISTAKES_TITLE, mistakeDetail, mistakeName, NO_MISTAKE } from '@wallet/client'
import type { Mistake, MistakeResult } from '@wallet/core'
import { ChevronDown, CircleAlert, CircleCheck, CircleHelp, FlaskConical } from 'lucide-react'
import { Field, INPUT, Panel } from './ui.tsx'

/** Lets the user pick what the wallet does wrong in this request. Closed, as few need it. */
export function MistakePicker(props: {
  possible: Mistake[]
  mistake?: Mistake
  disabled: boolean
  onPick: (mistake?: Mistake) => void
}) {
  const { possible, mistake, disabled, onPick } = props
  if (possible.length === 0) return null
  return (
    <Panel>
      <details className="group">
        <summary className="flex min-h-11 cursor-pointer list-none items-center gap-3">
          <FlaskConical size={20} className="shrink-0" />
          <span className="min-w-0 flex-1 font-semibold">{MISTAKES_TITLE}</span>
          <ChevronDown size={20} className="shrink-0 text-muted transition-transform group-open:rotate-180" />
        </summary>
        <div className="mt-2 space-y-3">
          <p className="text-muted text-sm">{MISTAKES_HINT}</p>
          <Field label="What to do wrong">
            <select
              className={INPUT}
              value={mistake ?? ''}
              disabled={disabled}
              onChange={(event) => onPick(possible.find((mistake) => mistake === event.target.value))}
            >
              <option value="">{NO_MISTAKE}</option>
              {possible.map((mistake) => (
                <option key={mistake} value={mistake}>
                  {mistakeName(mistake)}
                </option>
              ))}
            </select>
          </Field>
        </div>
      </details>
    </Panel>
  )
}

/** Next to the button that does it, also when the section to pick it is closed. */
export const MistakeWarning = ({ mistake }: { mistake?: Mistake }) => (
  // Always there, as a screen reader only says what changes in it
  <div role="status" className={mistake ? undefined : 'sr-only'}>
    {mistake && (
      <p className="flex gap-3 rounded-2xl bg-warn p-4 text-on-warn text-sm">
        <FlaskConical size={20} className="shrink-0" />
        <span className="min-w-0 break-words">
          <strong className="font-semibold">With a mistake: {mistakeName(mistake)}.</strong> {mistakeDetail(mistake)}
        </span>
      </p>
    )}
  </div>
)

const VERDICTS = {
  finding: { Icon: CircleAlert, color: 'bg-bad text-on-bad' },
  expected: { Icon: CircleCheck, color: 'bg-good text-on-good' },
  unknown: { Icon: CircleHelp, color: 'bg-warn text-on-warn' },
}

/** What the other side did with a mistake. */
export function MistakeOutcome({ mistake, party }: { mistake?: MistakeResult; party?: string }) {
  if (!mistake) return null
  const { kind, title, detail } = describeMistake(mistake, party)
  const { Icon, color } = VERDICTS[kind]
  return (
    <div className={`flex gap-3 rounded-2xl p-4 text-left text-sm ${color}`} role="note">
      <Icon size={20} className="shrink-0" />
      <div className="min-w-0 break-words">
        <p className="font-semibold">{title}</p>
        <p>{detail}</p>
      </div>
    </div>
  )
}
