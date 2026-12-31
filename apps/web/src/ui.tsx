import {
  claimLabel,
  claimText,
  groupClaims,
  isImage,
  issuerLabel,
  type Problem,
  partyName,
  problemText,
  unboundText,
} from '@wallet/client'
import type { ClaimLabel, CredentialFormatId, PartyView, RegistrationView } from '@wallet/core'
import { ChevronRight, CircleAlert, ShieldAlert, ShieldCheck, X } from 'lucide-react'
import { type ComponentProps, type ReactNode, useLayoutEffect, useRef } from 'react'

const BUTTON = {
  primary: 'bg-action text-on-action hover:opacity-90',
  secondary: 'bg-surface text-ink ring-1 ring-line ring-inset hover:bg-ground',
  danger: 'bg-bad text-on-bad hover:opacity-90',
}

const BUTTON_BASE =
  'flex min-h-12 w-full items-center justify-center gap-2 rounded-full px-5 py-3 font-semibold transition active:scale-[0.98]'

export function Button({
  variant = 'primary',
  ...props
}: Omit<ComponentProps<'button'>, 'className'> & { variant?: keyof typeof BUTTON }) {
  return <button type="button" {...props} className={`${BUTTON_BASE} ${BUTTON[variant]} disabled:opacity-50`} />
}

export const LinkButton = ({
  variant = 'primary',
  ...props
}: Omit<ComponentProps<'a'>, 'className'> & { variant?: keyof typeof BUTTON }) => (
  <a {...props} className={`${BUTTON_BASE} ${BUTTON[variant]}`} />
)

export const IconButton = ({ label, ...props }: Omit<ComponentProps<'button'>, 'className'> & { label: string }) => (
  <button
    type="button"
    aria-label={label}
    {...props}
    className="grid size-11 shrink-0 place-items-center rounded-full bg-surface text-ink ring-1 ring-line ring-inset hover:bg-ground disabled:opacity-50"
  />
)

export const INPUT = 'w-full rounded-xl border border-line bg-surface px-4 py-3 text-base placeholder:text-muted'

export const Field = ({ label, children }: { label: string; children: ReactNode }) => (
  // biome-ignore lint/a11y/noLabelWithoutControl: the control is in the children
  <label className="flex flex-col gap-2">
    <span className="font-medium text-sm">{label}</span>
    {children}
  </label>
)

/** A sheet over the wallet. As a native dialog it keeps the focus, and closes with Escape or the back button. */
export function Sheet(props: {
  title: string
  onClose: () => void
  /** While something is sent the sheet has to stay. */
  busy?: boolean
  footer?: ReactNode
  children: ReactNode
}) {
  const { title, onClose, busy = false, footer, children } = props
  const dialog = useRef<HTMLDialogElement>(null)

  // The browser gives the focus back to what opened the sheet, but only while the dialog is still in the page
  useLayoutEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => element?.close()
  }, [])

  return (
    <dialog
      ref={dialog}
      aria-label={title}
      onCancel={(event) => {
        // React also passes on the event of a sheet that is opened from this one
        if (event.target !== event.currentTarget) return
        event.preventDefault()
        if (!busy) onClose()
      }}
      onClose={({ target, currentTarget }) => {
        // Chrome closes it at the second Escape in a row, although the first one was refused
        if (target !== currentTarget || currentTarget.open || !currentTarget.isConnected) return
        if (busy) currentTarget.showModal()
        else onClose()
      }}
      className="mx-auto mt-auto mb-0 max-h-[94dvh] w-full max-w-lg animate-rise overflow-hidden rounded-t-3xl bg-ground text-ink backdrop:bg-black/50 sm:mb-auto sm:rounded-3xl"
    >
      <div className="flex max-h-[94dvh] flex-col">
        <header className="flex items-center justify-between gap-4 px-5 pt-5 pb-3">
          <h2 className="min-w-0 break-words font-semibold text-xl">{title}</h2>
          <IconButton label="Close" onClick={onClose} disabled={busy}>
            <X size={20} />
          </IconButton>
        </header>
        <div className="min-h-0 space-y-4 overflow-y-auto px-5 pt-1 pb-5">{children}</div>
        {footer && (
          <footer className="max-h-[60dvh] shrink-0 overflow-y-auto border-line border-t bg-ground px-5 pt-4 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
            {footer}
          </footer>
        )}
      </div>
    </dialog>
  )
}

export const Panel = ({ children }: { children: ReactNode }) => (
  <section className="rounded-2xl bg-surface p-4">{children}</section>
)

/** A line in a panel that opens a sheet with more. */
export const OpenRow = (props: { title: string; detail: string; problem?: boolean; onClick: () => void }) => (
  <button
    type="button"
    onClick={props.onClick}
    className="flex min-h-11 w-full items-center gap-3 py-3 text-left hover:opacity-80"
  >
    <span className="min-w-0 flex-1">
      <span className="block truncate font-medium">{props.title}</span>
      <span className="block truncate text-muted text-sm">{props.detail}</span>
    </span>
    {props.problem && <CircleAlert size={20} aria-label="Has a problem" className="shrink-0" />}
    <ChevronRight size={20} className="shrink-0 text-muted" />
  </button>
)

export const ErrorMessage = ({ error }: { error: Error | null }) =>
  error && (
    <p role="alert" className="flex gap-3 rounded-2xl bg-bad p-4 text-on-bad text-sm">
      <CircleAlert size={20} className="shrink-0" />
      <span className="min-w-0 break-words">{error.message}</span>
    </p>
  )

export function Party(props: {
  label: string
  party: Omit<PartyView, 'signed'>
  /** The origin of the website that asks or offers, when that is known. */
  website?: string
}) {
  const { label, party, website } = props
  const { trusted, reason } = party.trust

  return (
    <section className="overflow-hidden rounded-2xl bg-surface">
      <div className="p-4">
        <p className="text-muted text-sm">{label}</p>
        <p className="break-words font-semibold text-lg">{partyName(party)}</p>
        {website && <p className="break-words text-sm">On the website {new URL(website).host}</p>}
      </div>
      <p
        className={`flex items-center gap-2 px-4 py-3 text-sm ${trusted ? 'bg-good text-on-good' : 'bg-warn text-on-warn'}`}
      >
        {trusted ? <ShieldCheck size={18} className="shrink-0" /> : <ShieldAlert size={18} className="shrink-0" />}
        <span>
          <strong className="font-semibold">{trusted ? 'Trusted' : 'Not verified'}.</strong> {reason}
        </span>
      </p>
      {party.registration && <Registration registration={party.registration} />}
    </section>
  )
}

function Registration({ registration }: { registration: RegistrationView }) {
  const { valid, reason, purpose, privacyPolicy, issues } = registration
  if (!valid) {
    return (
      <p className="flex gap-2 border-line border-t bg-warn px-4 py-3 text-on-warn text-sm">
        <ShieldAlert size={18} className="shrink-0" />
        <span className="min-w-0 break-words">
          <strong className="font-semibold">Registration not valid.</strong> {reason}
        </span>
      </p>
    )
  }

  return (
    <>
      <div className="space-y-1 p-4 text-sm">
        <p className="text-muted">Registered purpose</p>
        <p className="break-words font-medium">{purpose ?? 'None given'}</p>
        {/* From the certificate, so it could be any kind of link */}
        {privacyPolicy && /^https?:/.test(privacyPolicy) && (
          <a
            href={privacyPolicy}
            target="_blank"
            rel="noreferrer"
            className="inline-flex min-h-11 items-center font-semibold underline underline-offset-4"
          >
            Privacy policy
          </a>
        )}
      </div>
      {issues.length > 0 && (
        <div role="alert" className="flex gap-2 bg-bad px-4 py-3 text-on-bad text-sm">
          <CircleAlert size={18} className="shrink-0" />
          <div className="min-w-0">
            <p className="font-semibold">This goes beyond what it registered</p>
            <ul className="mt-1 space-y-1 break-words">
              {issues.map((issue) => (
                <li key={issue}>{issue}</li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </>
  )
}

interface ClaimContext {
  labels?: ClaimLabel[]
  path: (string | number)[]
}

function ClaimValue({ name, value, ...context }: ClaimContext & { name: string; value: unknown }) {
  if (isImage(value)) return <img src={value} alt={claimLabel(name)} className="max-h-36 min-w-12 rounded-lg" />
  if (Array.isArray(value)) {
    if (value.every((entry) => typeof entry !== 'object')) return value.map(claimText).join(', ')
    return value.map((entry, index) => (
      // biome-ignore lint/suspicious/noArrayIndexKey: claims don't change
      <ClaimValue key={index} {...context} path={[...context.path, index]} name={name} value={entry} />
    ))
  }
  if (typeof value === 'object' && value !== null) {
    return <ClaimList {...context} claims={value as Record<string, unknown>} nested />
  }
  return claimText(value)
}

function ClaimList(props: ClaimContext & { claims: Record<string, unknown>; nested?: boolean }) {
  const { claims, labels, path, nested = false } = props
  return (
    <dl className={nested ? 'mt-1 space-y-2 border-line border-l-2 pl-3' : 'divide-y divide-line'}>
      {Object.entries(claims).map(([name, value]) => (
        <div key={name} className={nested ? '' : 'py-3 first:pt-0 last:pb-0'}>
          <dt className="text-muted text-sm">{issuerLabel(labels, [...path, name]) ?? claimLabel(name)}</dt>
          <dd className="break-words font-medium">
            <ClaimValue labels={labels} path={[...path, name]} name={name} value={value} />
          </dd>
        </div>
      ))}
    </dl>
  )
}

export function Claims(props: {
  format: CredentialFormatId
  claims: Record<string, unknown>
  /** What the issuer calls the claims. */
  labels?: ClaimLabel[]
}) {
  const { format, claims, labels } = props
  const groups: [string[], unknown][] =
    format === 'mso_mdoc' ? Object.entries(claims).map(([namespace, group]) => [[namespace], group]) : [[[], claims]]
  const filled = groups.filter(([, group]) => Object.keys(group as object).length > 0)
  if (filled.length === 0) return <p className="text-muted">No personal data</p>
  return filled.map(([path, group]) => (
    <ClaimList key={path.join()} labels={labels} path={path} claims={group as Record<string, unknown>} />
  ))
}

/** Which claims there are, when their values are not known. */
export function ClaimNames({ format, claims }: { format: CredentialFormatId; claims: ClaimLabel[] }) {
  const groups = groupClaims(format, claims)
  if (groups.length === 0) return <p className="text-muted">Not described by the issuer</p>

  return (
    <ul className="divide-y divide-line">
      {groups.map(({ name, parts }) => (
        <li key={name} className="py-2.5 first:pt-0 last:pb-0">
          <p className="break-words font-medium">{name}</p>
          {parts.length > 0 && <p className="break-words text-muted text-sm">{parts.join(', ')}</p>}
        </li>
      ))}
    </ul>
  )
}

export const Warning = ({ children }: { children: string }) => (
  <p className="flex gap-3 rounded-2xl bg-warn p-4 text-on-warn text-sm">
    <CircleAlert size={20} className="shrink-0" />
    <span className="min-w-0 break-words">{children}</span>
  </p>
)

export const ProblemMessage = ({ problem }: { problem?: Problem }) =>
  problem && <Warning>{problemText(problem)}</Warning>

/** For a credential that anyone with a copy could use. */
export const UnboundMessage = ({ unbound, sharing }: { unbound?: boolean; sharing?: boolean }) =>
  unbound && <Warning>{unboundText({ sharing })}</Warning>
