import type { CredentialDisplay, CredentialFormatId, CredentialView } from '@wallet/core'
import { useState } from 'react'
import { displayOf, FORMAT_NAMES, flatClaims, imageUrl, partyName } from './format.ts'
import { type Problem, problemLabel } from './ui.tsx'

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
  /** Where the images of the issuer are from: a credential in the wallet, or an offer. Without it they are not shown. */
  images?: Parameters<typeof imageUrl>[0]
  name: string
  format: CredentialFormatId
  issuer: string
  claims?: Record<string, unknown>
  display?: CredentialDisplay[]
  problem?: Problem
}

/** An issuer that only chose the background could make the text unreadable. */
const readableOn = (color: string) => {
  const [, r = '0', g = '0', b = '0'] =
    /^#(..)(..)(..)/.exec(color) ?? /^#(.)(.)(.)/.exec(color)?.map((part) => part + part) ?? []
  const [red, green, blue] = [r, g, b].map((part) => Number.parseInt(part, 16)) as [number, number, number]
  return red * 0.299 + green * 0.587 + blue * 0.114 > 150 ? '#000000' : '#ffffff'
}

/** An image of the issuer, which may be gone by now. */
function IssuerImage({ src, className }: { src: string; className: string }) {
  const [failed, setFailed] = useState(false)
  return failed ? null : <img src={src} alt="" className={className} onError={() => setFailed(true)} />
}

/** The card of a credential in the wallet. */
export const StoredCredentialCard = ({ credential, problem }: { credential: CredentialView; problem?: Problem }) => (
  <CredentialCard
    {...credential}
    images={{ type: 'credentials', id: credential.id }}
    issuer={partyName({ name: credential.issuerName, identifier: credential.credentialIssuer })}
    problem={problem}
  />
)

export function CredentialCard({ images, name, format, issuer, claims = {}, display, problem }: CardData) {
  const seed = seedOf(`${format} ${name}`)
  const { given_name, family_name } = flatClaims(format, claims)
  const holder = [given_name, family_name].filter((part) => typeof part === 'string').join(' ')
  const look = displayOf({ name, display })
  const background = images && look.backgroundImage ? imageUrl(images, look.backgroundImage) : undefined
  const color = look.backgroundColor ?? (COLORS[seed % COLORS.length] as string)
  const textColor = (look.backgroundColor && look.textColor) ?? readableOn(color)

  return (
    <div
      className="relative flex aspect-[1.586] w-full flex-col justify-between overflow-hidden rounded-2xl text-left shadow-[0_-1px_0_rgb(255_255_255/0.25)_inset,0_10px_24px_-12px_rgb(0_0_0/0.55)] ring-1 ring-white/15 ring-inset"
      style={{ backgroundColor: color, color: textColor }}
    >
      {!background && <Guilloche seed={seed} />}
      <div className={`relative flex items-start justify-between gap-3 px-5 ${background ? 'py-3.5' : 'pt-5'}`}>
        <div className="flex min-w-0 items-center gap-3">
          {images && look.logo && (
            <IssuerImage src={imageUrl(images, look.logo)} className="size-10 shrink-0 rounded-lg object-contain" />
          )}
          <div className="min-w-0">
            <p className="truncate font-semibold text-lg leading-tight">{look.name}</p>
            <p className="truncate text-sm">{issuer}</p>
          </div>
        </div>
        <span className="shrink-0 rounded-full bg-black/60 px-2.5 py-1 font-medium text-white text-xs">
          {problem ? problemLabel(problem) : FORMAT_NAMES[format]}
        </span>
      </div>
      {background ? (
        // Below the name and not behind it, as most of these images have a logo and text themselves
        <IssuerImage src={background} className="min-h-0 w-full flex-1 object-cover object-bottom" />
      ) : (
        <p className="relative truncate px-5 pb-5 font-medium text-xl">{holder}</p>
      )}
    </div>
  )
}
