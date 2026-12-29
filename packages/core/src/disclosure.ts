type Path = (string | number | null)[]
export type Frame = { [key: string]: true | Frame }

export interface ClaimQuery {
  path: Path
  values?: (string | number | boolean)[]
}

const isContainer = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

/** Selects a claim with everything in it. A verifier that asks for an object expects its content. */
function selectAll(value: unknown): true | Frame {
  if (!isContainer(value)) return true
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, selectAll(child)]))
}

function select(value: unknown, path: Path, values: ClaimQuery['values']): true | Frame | undefined {
  const [element, ...rest] = path
  if (element === undefined) {
    if (values && !values.includes(value as string)) return undefined
    return selectAll(value)
  }
  if (!isContainer(value)) return undefined

  const frame: Frame = {}
  for (const key of element === null ? Object.keys(value) : [String(element)]) {
    if (!Object.hasOwn(value, key)) continue
    const child = select(value[key], rest, values)
    if (child !== undefined) Object.defineProperty(frame, key, { value: child, enumerable: true, configurable: true })
  }
  return Object.keys(frame).length > 0 ? frame : undefined
}

function merge(a: true | Frame | undefined, b: true | Frame | undefined): true | Frame | undefined {
  if (a === undefined || a === true) return b ?? a
  if (b === undefined || b === true) return a
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  return Object.fromEntries([...keys].map((key) => [key, merge(a[key], b[key]) as true | Frame]))
}

/** The presentation frame that discloses the queried claims, and no other selectively disclosable claim. */
export function presentationFrame(claims: Record<string, unknown>, queries: ClaimQuery[]): Frame {
  const frame = queries
    .map((query) => select(claims, query.path, query.values))
    .reduce<true | Frame | undefined>(merge, undefined)
  return frame === undefined || frame === true ? {} : frame
}
