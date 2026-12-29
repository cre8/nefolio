import type { PartyView } from '@wallet/core'
import type { ComponentProps, ReactNode } from 'react'

const BUTTON = {
  primary: 'bg-blue-700 text-white hover:bg-blue-800',
  secondary: 'border border-slate-300 bg-white hover:bg-slate-100',
}

export function Button({
  variant = 'primary',
  ...props
}: Omit<ComponentProps<'button'>, 'className'> & { variant?: keyof typeof BUTTON }) {
  return (
    <button
      type="button"
      {...props}
      className={`rounded-lg px-4 py-2.5 font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 disabled:opacity-50 ${BUTTON[variant]}`}
    />
  )
}

export const INPUT =
  'w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 focus-visible:outline-2 focus-visible:outline-blue-700'

export const Card = ({ children }: { children: ReactNode }) => (
  <section className="space-y-3 rounded-xl border border-slate-200 bg-white p-4">{children}</section>
)

export const ErrorMessage = ({ error }: { error: Error | null }) =>
  error && (
    <p role="alert" className="break-words rounded-lg bg-red-50 p-3 text-red-800 text-sm">
      {error.message}
    </p>
  )

export function Party({ label, party }: { label: string; party: PartyView }) {
  return (
    <Card>
      <p className="text-slate-600 text-sm">{label}</p>
      {party.name && <p className="font-semibold text-lg">{party.name}</p>}
      <p className="break-all text-slate-600 text-sm">{party.identifier}</p>
      <p
        className={`rounded-lg p-3 text-sm ${party.trust.trusted ? 'bg-green-50 text-green-900' : 'bg-amber-50 text-amber-900'}`}
      >
        {party.trust.trusted ? 'Trusted' : 'Not verified'}: {party.trust.reason}
      </p>
    </Card>
  )
}

export function Claims({ claims }: { claims: Record<string, unknown> }) {
  const entries = Object.entries(claims)
  if (entries.length === 0) return <p className="text-slate-600 text-sm">No personal data</p>
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
      {entries.map(([name, value]) => (
        <div key={name} className="contents">
          <dt className="text-slate-600">{name}</dt>
          <dd className="break-words font-medium">
            {typeof value === 'object' ? JSON.stringify(value) : String(value)}
          </dd>
        </div>
      ))}
    </dl>
  )
}
