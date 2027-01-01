import type { MistakeResult } from './mistakes.ts'

export type WalletErrorCode =
  /** The input is not a request the wallet can read, or it is not valid. */
  | 'invalid_request'
  /** The request is valid, but uses something this wallet does not implement. */
  | 'unsupported'
  /** The request does not exist, expired, or was already handled. */
  | 'request_not_found'
  /** No credential in the wallet matches the request. */
  | 'no_matching_credential'
  /** The party is not trusted, and the wallet is set to refuse those. */
  | 'untrusted'
  /** The user did not confirm the presentation, in the way that the wallet is set to ask for. */
  | 'not_confirmed'
  /** The user revoked the wallet, so it can't receive or renew anything any more. */
  | 'wallet_revoked'
  /** The issuer returned an error, or a credential that is not valid. */
  | 'issuer_error'
  /** The verifier did not accept the response. */
  | 'verifier_error'

export class WalletError extends Error {
  readonly code: WalletErrorCode
  /** The log that shows what happened before, see `ProtocolLog`. */
  logId?: string
  /** Whether the other side said no, and not that something else went wrong. Only set for a verifier. */
  refused?: boolean
  /** Set when the wallet made a mistake on purpose before. */
  mistake?: MistakeResult

  constructor(code: WalletErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'WalletError'
    this.code = code
  }
}

/** Someone else is doing the same right now, such as another client that renews the credential. */
export class BusyError extends WalletError {}

/** Runs `action`, and reports what it throws as a {@link WalletError}. This is a test wallet, so the cause is shown. */
export async function withErrorCode<T>(code: WalletErrorCode, message: string, action: () => Promise<T>): Promise<T> {
  try {
    return await action()
  } catch (error) {
    if (error instanceof WalletError) throw error
    throw new WalletError(code, `${message}: ${describe(error)}`, { cause: error })
  }
}

/**
 * Errors of the libraries can end with JSON, in which the description, or else the code, says the most. When the library
 * can't read the answer of the other side, it is a text with all of it. The rest is left out, as it can be personal data.
 */
function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  // Of a failed query of the storage, whose message has all values: credentials, tokens and keys
  if ('query' in error && 'params' in error) return 'The storage could not be used'
  const start = error.message.search(/\n[{"]/)
  if (start < 0) return error.message
  try {
    let answer = JSON.parse(error.message.slice(start))
    if (typeof answer === 'string') {
      // What the library says about an answer that isn't valid, without the values
      if (answer.startsWith('Invalid credential response')) return `${error.message.slice(0, start)}: ${answer}`
      answer = JSON.parse(answer)
    }
    const { error: code, error_description: description } = answer ?? {}
    if (typeof description === 'string') return description
    if (typeof code === 'string') return `${error.message.slice(0, start)} (${code})`
  } catch {
    // Not JSON after all
  }
  return error.message.slice(0, start)
}
