import type { CredentialDisplay, CredentialFormatId } from '@wallet/core'
import { displayOf, flatClaims } from './format.ts'

const COLORS = ['#2743d6', '#0a6c68', '#86285f', '#b03e1f', '#4a3aa8', '#1f5c8f']

/** The same credential always gets the same look. */
function seedOf(text: string): number {
  let seed = 7
  for (const char of text) seed = (seed * 31 + char.charCodeAt(0)) % 100_003
  return seed
}

/** An issuer that only chose the background could make the text unreadable. */
const readableOn = (color: string) => {
  const [, r = '0', g = '0', b = '0'] =
    /^#(..)(..)(..)/.exec(color) ?? /^#(.)(.)(.)/.exec(color)?.map((part) => part + part) ?? []
  const [red, green, blue] = [r, g, b].map((part) => Number.parseInt(part, 16)) as [number, number, number]
  return red * 0.299 + green * 0.587 + blue * 0.114 > 150 ? '#000000' : '#ffffff'
}

/** How to draw the card of a credential. */
export function cardLook(credential: {
  name: string
  format: CredentialFormatId
  claims?: Record<string, unknown>
  display?: CredentialDisplay[]
}) {
  const { name, format, claims = {}, display } = credential
  const seed = seedOf(`${format} ${name}`)
  const { given_name, family_name } = flatClaims(format, claims)
  const look = displayOf({ name, display })
  const color = look.backgroundColor ?? (COLORS[seed % COLORS.length] as string)
  return {
    look,
    seed,
    holder: [given_name, family_name].filter((part) => typeof part === 'string').join(' '),
    color,
    textColor: (look.backgroundColor && look.textColor) ?? readableOn(color),
  }
}

/** The fine line pattern that is printed on identity documents: one path, that is drawn with each of the transforms. */
export function guilloche(seed: number) {
  const petals = 5 + (seed % 6)
  const depth = 0.24 + (seed % 5) * 0.05
  const points = Array.from({ length: 241 }, (_, index) => {
    const angle = (index / 240) * 2 * Math.PI
    const radius = 150 * (1 + depth * Math.sin(petals * angle))
    return `${(radius * Math.cos(angle)).toFixed(1)} ${(radius * Math.sin(angle)).toFixed(1)}`
  })
  return {
    path: `M${points.join('L')}Z`,
    transforms: Array.from(
      { length: 18 },
      (_, index) => `rotate(${(index * 360) / petals / 18}) scale(${1.25 - index * 0.055})`
    ),
  }
}
