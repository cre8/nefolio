import type { ApproveResult, DeferredView } from '@wallet/core'
import { displayOf } from './format.ts'

/** What the server says about the credentials that aren't ready. */
export interface DeferredCheck {
  deferred: DeferredView[]
  changed: boolean
  /** Whether the server also asks when no client is open. An older one doesn't say it. */
  background?: boolean
}

/** Whether one of them arrived, failed or was cancelled. The server or another device can have been first. */
export const hasNews = (check: DeferredCheck, previous?: DeferredCheck) =>
  check.changed || Boolean(previous?.deferred.some(({ id }) => !check.deferred.some((other) => other.id === id)))

/** In milliseconds. The issuer says when it can be asked again. */
export function nextCheckIn(deferred: DeferredView[] = [], now = Date.now()): number | false {
  if (deferred.length === 0) return false
  const next = Math.min(...deferred.map(({ nextCheckAt }) => nextCheckAt)) - now
  // Not more often than is useful, and often enough to notice what another device did
  return Math.min(Math.max(next + 500, 2000), 5 * 60 * 1000)
}

export const nextCheckTime = ({ nextCheckAt }: DeferredView, background = false, now = Date.now()) => {
  if (background) return 'The wallet keeps asking, also when it is closed.'
  if (nextCheckAt - now < 60 * 1000) return 'The wallet will ask again in a moment.'
  const date = new Date(nextCheckAt)
  const today = date.toDateString() === new Date(now).toDateString()
  const time = date.toLocaleString(
    'en-GB',
    today ? { timeStyle: 'short' } : { dateStyle: 'medium', timeStyle: 'short' }
  )
  return `The wallet will ask again ${today ? 'at' : 'on'} ${time}, when it is open.`
}

const names = (credentials: Parameters<typeof displayOf>[0][]) =>
  credentials.map((credential) => displayOf(credential).name).join(', ')

export const deferredMessage = (deferred: DeferredView[]) =>
  `The issuer is still preparing ${names(deferred)}. It will be added once it is ready.`

/** What to tell the user after they approved a request. */
export function resultMessage(
  result: Exclude<ApproveResult, { type: 'authorization' | 'presentation_required' }>,
  verifier = 'The verifier',
  /** Whether the user confirmed a transaction with it. */
  confirmed = false
): string {
  if (result.type === 'presentation') return `${verifier} received your ${confirmed ? 'confirmation' : 'data'}.`
  return result.credentials.length > 0
    ? `${names(result.credentials)} is now in your wallet.`
    : deferredMessage(result.deferred)
}
