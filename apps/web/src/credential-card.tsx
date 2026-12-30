import { cardLook, FORMAT_NAMES, guilloche, imageUrl, type Problem, partyName, problemLabel } from '@wallet/client'
import type { CredentialDisplay, CredentialFormatId, CredentialView } from '@wallet/core'
import { useState } from 'react'

/** The fine line pattern that is printed on identity documents. */
function Guilloche({ seed }: { seed: number }) {
  const { path, transforms } = guilloche(seed)

  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 400 252"
      preserveAspectRatio="xMidYMid slice"
      className="absolute inset-0 size-full"
    >
      <g transform="translate(318 150)" fill="none" stroke="#fff" strokeOpacity="0.2" strokeWidth="0.7">
        {transforms.map((transform) => (
          <path key={transform} d={path} transform={transform} />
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

/** The card of a credential in the wallet. */
export const StoredCredentialCard = ({ credential, problem }: { credential: CredentialView; problem?: Problem }) => (
  <CredentialCard
    {...credential}
    images={{ type: 'credentials', id: credential.id }}
    issuer={partyName({ name: credential.issuerName, identifier: credential.credentialIssuer })}
    problem={problem}
  />
)

export function CredentialCard({ images, name, format, issuer, claims, display, problem }: CardData) {
  const { look, seed, holder, color, textColor } = cardLook({ name, format, claims, display })
  // They may be gone by now
  const [failed, setFailed] = useState<string[]>([])
  const urlOf = (image?: string) => {
    const url = images && image ? imageUrl(images, image) : undefined
    return url && !failed.includes(url) ? url : undefined
  }
  const logo = urlOf(look.logo)
  const background = urlOf(look.backgroundImage)

  return (
    <div
      className={`relative flex w-full flex-col justify-between overflow-hidden rounded-2xl text-left shadow-[0_-1px_0_rgb(255_255_255/0.25)_inset,0_10px_24px_-12px_rgb(0_0_0/0.55)] ring-1 ring-white/15 ring-inset ${background ? '' : 'aspect-[1.586]'}`}
      style={{ backgroundColor: color, color: textColor }}
    >
      {!background && <Guilloche seed={seed} />}
      {/* As high as what stays visible of it in the stack, see `Credentials` */}
      <div className="relative flex h-18 shrink-0 items-center justify-between gap-3 px-5">
        <div className="flex min-w-0 items-center gap-3">
          {logo && (
            <img
              src={logo}
              alt=""
              className="size-10 shrink-0 rounded-lg object-contain"
              onError={() => setFailed([...failed, logo])}
            />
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
        // Below the name and not behind it, and all of it, as most of these images are a whole card with a logo and text
        <img
          src={background}
          alt=""
          className="aspect-[1.586] w-full object-cover"
          onError={() => setFailed([...failed, background])}
        />
      ) : (
        <p className="relative truncate px-5 pb-5 font-medium text-xl">{holder}</p>
      )}
    </div>
  )
}
