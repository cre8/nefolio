import type { HistoryEntry, LogAction, LogFlow, LogPart, LogStep, LogValue, MistakeResult } from '@wallet/core'
import { partyName } from './format.ts'

/** The server deletes it after this. */
const LIFETIME_MS = 7 * 24 * 60 * 60 * 1000

/** A request that failed without an entry in the history. */
export interface FailedRequest {
  id: string
  createdAt: number
  flow: LogFlow
  party?: string
  message: string
}

/** The log that shows why a request failed, if the wallet has one. See `unwrap`. */
export const logIdOf = (error: Error | null): string | undefined => (error as { logId?: string } | null)?.logId

export const hasLog = ({ type, createdAt }: HistoryEntry) => type !== 'deletion' && createdAt > Date.now() - LIFETIME_MS

export const LOG_HINT = 'Tokens, codes and the values of your data are not in here.'
export const NO_LOG = 'There is nothing in this log. The wallet deletes it after seven days.'

const FAILURES: Record<LogFlow, string> = {
  offer: 'Offer failed',
  presentation: 'Request failed',
  issuer: 'Issuer could not be read',
  renewal: 'Could not be renewed',
  deferred: 'Could not be received',
}
export const failureTitle = ({ flow }: FailedRequest) => FAILURES[flow]
export const failureParty = ({ party }: FailedRequest) => (party ? partyName({ identifier: party }) : 'Unknown')

export type ActivityItem = { type: 'entry'; entry: HistoryEntry } | { type: 'failure'; failure: FailedRequest }

/** Both in one list, the newest first. */
export function mergeActivity(entries: HistoryEntry[] = [], failures: FailedRequest[] = []): ActivityItem[] {
  const timeOf = (item: ActivityItem) => (item.type === 'entry' ? item.entry : item.failure).createdAt
  return [
    ...entries.map((entry): ActivityItem => ({ type: 'entry', entry })),
    ...failures.map((failure): ActivityItem => ({ type: 'failure', failure })),
  ].sort((a, b) => timeOf(b) - timeOf(a))
}

const ACTIONS: Record<LogAction, string> = {
  receive: 'Opened',
  approve: 'Approved',
  continue: 'Returned to the issuer',
  complete: 'Back from the issuer',
  decline: 'Declined',
  renew: 'Renewed',
  check: 'Checked again',
}

export interface LogStepView {
  title: string
  detail?: string
  /** The one that went wrong. */
  failed: boolean
  /** What opens with the step. */
  sections: { title: string; content: string }[]
}

/** The steps of a log, in the groups in which the user started them. */
export const describeLog = (
  parts: LogPart[]
): { title: string; time: string; setup?: string; mistake?: MistakeResult; steps: LogStepView[] }[] =>
  parts.map(({ action, createdAt, setup, mistake, steps }) => {
    const error = steps.findIndex(({ type }) => type === 'error')
    return {
      title: ACTIONS[action] ?? action,
      time: new Date(createdAt).toLocaleTimeString('en-GB'),
      setup: setup && `Your settings: ${setup.join(' · ')}`,
      mistake,
      // Others can also have a bad status, such as when a server asks for another nonce first
      steps: steps.map((step, index) => ({
        ...describeStep(step),
        failed: error !== -1 && (index === error || (index === error - 1 && wasRefused(step))),
      })),
    }
  })

const wasRefused = (step: LogStep) => step.type === 'exchange' && (step.status === undefined || step.status >= 400)

function describeStep(step: LogStep): Omit<LogStepView, 'failed'> {
  if (step.type === 'received') {
    const { address, protocol, origin, data } = step
    return {
      title: 'Received by the wallet',
      detail: [protocol, origin, address].filter(Boolean).join(' · '),
      sections: sectionsOf({ Content: data }),
    }
  }
  if (step.type === 'returned') {
    return { title: 'Returned to the website', detail: step.protocol, sections: sectionsOf({ Content: step.data }) }
  }
  if (step.type === 'error') {
    const [message = 'Something went wrong', ...causes] = step.messages
    return {
      title: message,
      detail: step.code,
      sections: sectionsOf({ 'Caused by': causes.join('\n\n') || undefined }),
    }
  }
  const { method, url, query, status, duration, failure, request, response } = step
  const { host, pathname } = URL.canParse(url) ? new URL(url) : { host: '', pathname: url }
  return {
    title: `${method.toUpperCase()} ${decodePath(pathname)}`,
    detail: [host, status ?? failure ?? 'No response', `${duration} ms`].filter(Boolean).join(' · '),
    sections: sectionsOf({
      Address: url,
      Query: query,
      'Request headers': request.headers,
      'Request body': request.body,
      'Response headers': response?.headers,
      'Response body': response?.body,
    }),
  }
}

/** `[hidden]` in a path. */
const decodePath = (path: string) => path.replaceAll('%5B', '[').replaceAll('%5D', ']')

const sectionsOf = (contents: Record<string, LogValue | undefined>) =>
  Object.entries(contents)
    .filter(([, content]) => content !== undefined && JSON.stringify(content) !== '{}')
    .map(([title, content]) => ({
      title,
      content: typeof content === 'string' ? content : JSON.stringify(content, null, 2),
    }))
