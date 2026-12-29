export type WalletErrorCode =
  /** The input is not a request the wallet can read, or it is not valid. */
  | 'invalid_request'
  /** The request is valid, but uses something this wallet does not implement. */
  | 'unsupported'
  /** The request does not exist, expired, or was already handled. */
  | 'request_not_found'
  /** No credential in the wallet matches the request. */
  | 'no_matching_credential'
  /** The issuer returned an error, or a credential that is not valid. */
  | 'issuer_error'
  /** The verifier did not accept the response. */
  | 'verifier_error'

export class WalletError extends Error {
  readonly code: WalletErrorCode

  constructor(code: WalletErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'WalletError'
    this.code = code
  }
}

/** Runs `action`, and reports what it throws as a {@link WalletError}. This is a test wallet, so the cause is shown. */
export async function withErrorCode<T>(code: WalletErrorCode, message: string, action: () => Promise<T>): Promise<T> {
  try {
    return await action()
  } catch (error) {
    if (error instanceof WalletError) throw error
    throw new WalletError(code, `${message}: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    })
  }
}
