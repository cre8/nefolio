import { scrubText } from '@wallet/monitoring'
import { DrizzleQueryError } from 'drizzle-orm'

const isOfQuery = (error: unknown): boolean =>
  error instanceof Error && (error instanceof DrizzleQueryError || isOfQuery(error.cause))

/** Where it happened. The stack starts with the message, which has the values too. */
function framesOf({ stack = '', message }: Error): string {
  const start = stack.indexOf(message)
  return start < 0 ? '' : stack.slice(start + message.length)
}

function textOf(error: unknown): string {
  if (!(error instanceof Error)) return scrubText(String(error))
  const text = `${error.name}: ${scrubText(error.message)}${framesOf(error)}`
  return error.cause ? `${text}\nCaused by ${textOf(error.cause)}` : text
}

/**
 * What to log of an error. Drizzle puts the values of a failed query into its message, its stack and a property, and those
 * are whole credentials, keys and session tokens. So of such an error only the SQL, the causes and where it happened are left.
 */
export const loggable = (error: unknown): unknown => (isOfQuery(error) ? textOf(error) : error)
