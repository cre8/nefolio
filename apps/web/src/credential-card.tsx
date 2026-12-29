import type { CredentialFormatId } from '@wallet/core'
import { FORMAT_NAMES, flatClaims, shortIdentifier } from './format.ts'

const COLORS = ['#2743d6', '#0a6c68', '#86285f', '#b03e1f', '#4a3aa8', '#1f5c8f']

/** The same credential always gets the same look. */
function seedOf(text: string): number {
  let seed = 7
  for (const char of text) seed = (seed * 31 + char.charCodeAt(0)) % 100_003
  return seed
}

/** The fine line pattern that is printed on identity documents. */
function Guilloche({ seed }: { seed: number }) {
  const petals = 5 + (seed % 6)
  const depth = 0.24 + (seed % 5) * 0.05
  const points = Array.from({ length: 241 }, (_, index) => {
    const angle = (index / 240) * 2 * Math.PI
    const radius = 150 * (1 + depth * Math.sin(petals * angle))
    return `${(radius * Math.cos(angle)).toFixed(1)} ${(radius * Math.sin(angle)).toFixed(1)}`
  })
  const path = `M${points.join('L')}Z`

  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 400 252"
      preserveAspectRatio="xMidYMid slice"
      className="absolute inset-0 size-full"
    >
      <g transform="translate(318 150)" fill="none" stroke="#fff" strokeOpacity="0.2" strokeWidth="0.7">
        {Array.from({ length: 18 }, (_, index) => (
          <path
            // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list
            key={index}
            d={path}
            transform={`rotate(${(index * 360) / petals / 18}) scale(${1.25 - index * 0.055})`}
          />
        ))}
      </g>
    </svg>
  )
}

export interface CardData {
  name: string
  format: CredentialFormatId
  issuer: string
  claims?: Record<string, unknown>
}

export function CredentialCard({ name, format, issuer, claims = {} }: CardData) {
  const seed = seedOf(`${format} ${name}`)
  const { given_name, family_name } = flatClaims(format, claims)
  const holder = [given_name, family_name].filter((part) => typeof part === 'string').join(' ')

  return (
    <div
      className="relative flex aspect-[1.586] w-full flex-col justify-between overflow-hidden rounded-2xl p-5 text-left text-white shadow-[0_-1px_0_rgb(255_255_255/0.25)_inset,0_10px_24px_-12px_rgb(0_0_0/0.55)] ring-1 ring-white/15 ring-inset"
      style={{ backgroundColor: COLORS[seed % COLORS.length] }}
    >
      <Guilloche seed={seed} />
      <div className="relative flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate font-semibold text-lg leading-tight">{name}</p>
          <p className="truncate text-sm text-white/85">{shortIdentifier(issuer)}</p>
        </div>
        <span className="shrink-0 rounded-full bg-black/25 px-2.5 py-1 font-medium text-xs">
          {FORMAT_NAMES[format]}
        </span>
      </div>
      <p className="relative truncate font-medium text-xl">{holder}</p>
    </div>
  )
}
