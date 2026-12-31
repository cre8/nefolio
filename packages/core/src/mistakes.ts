import { WalletError } from './error.ts'
import type { PresentationOption, PresentationRequest } from './types.ts'

/**
 * What the wallet can do wrong on purpose, so that someone who tests an issuer or a verifier can see that it is refused.
 * The user chooses one for a single request. It is always from these lists, and docs/testing.md says what each one breaks.
 */
export const PRESENTATION_MISTAKES = [
  'wrong_nonce',
  'wrong_audience',
  'old_key_binding',
  'expired_key_binding',
  'future_key_binding',
  'wrong_key',
  'no_key_binding',
  'changed_claim',
  'wrong_transaction_data',
  'wrong_session_transcript',
] as const
export type PresentationMistake = (typeof PRESENTATION_MISTAKES)[number]

export const ISSUANCE_MISTAKES = [
  'wrong_proof_nonce',
  'missing_proof_nonce',
  'expired_proof',
  'wrong_proof_key',
  'wrong_dpop_proof',
  'expired_wallet_attestation',
  'revoked_wallet_attestation',
  'wrong_pkce_verifier',
] as const
export type IssuanceMistake = (typeof ISSUANCE_MISTAKES)[number]

export type Mistake = PresentationMistake | IssuanceMistake

/** A mistake that was made, and what the other side did. */
export interface MistakeResult {
  type: Mistake
  /**
   * `accepted` is what a tester looks for. `unknown` when the wallet can't tell: a website got the response, there was no
   * answer, or the other side failed or refused something else.
   */
  outcome: 'accepted' | 'refused' | 'unknown'
}

/** Those that can be made with one of the credentials for a request, and that a verifier then has to refuse. */
export function presentationMistakes(
  { request, view }: Pick<PresentationRequest, 'request' | 'view'>,
  { queryId, option }: { queryId: string; option: PresentationOption }
): PresentationMistake[] {
  // The issuer goes on with the issuance after it, so what became of the presentation alone is not known
  if (view.forIssuance) return []
  const changeable: PresentationMistake[] = Object.keys(option.disclosedClaims).length > 0 ? ['changed_claim'] : []
  const { credentials = [] } = ('dcql_query' in request ? (request.dcql_query ?? {}) : {}) as {
    credentials?: { id: string; require_cryptographic_holder_binding?: boolean }[]
  }
  const query = credentials.find(({ id }) => id === queryId)
  // A verifier that doesn't ask for the proof of the key doesn't have to check it
  if (option.unbound || query?.require_cryptographic_holder_binding === false) return changeable
  if (option.format === 'mso_mdoc') return ['wrong_session_transcript', 'wrong_key', ...changeable]
  return [
    'wrong_nonce',
    'wrong_audience',
    'old_key_binding',
    'expired_key_binding',
    'future_key_binding',
    'wrong_key',
    'no_key_binding',
    ...changeable,
    ...(view.transactionQueries?.some((ids) => ids.includes(queryId)) ? (['wrong_transaction_data'] as const) : []),
  ]
}

/** Whether a status says no to what was sent. One that fails, is too busy or knows no such address says nothing about it. */
export const isRefusal = (status: number): boolean => status >= 400 && status < 500 && ![404, 408, 429].includes(status)

export function checkMistakesAllowed(mistake: Mistake | undefined, allowed: boolean | undefined): void {
  if (mistake !== undefined && !allowed) {
    throw new WalletError('unsupported', 'This server does not allow deliberate mistakes')
  }
}

/** Throws unless the mistake is allowed here, and is one of those that can be made. Without one there is nothing to check. */
export function checkMistake<T extends Mistake>(
  mistake: Mistake | undefined,
  { allowed, possible }: { allowed: boolean | undefined; possible: T[] }
): asserts mistake is T | undefined {
  checkMistakesAllowed(mistake, allowed)
  if (mistake !== undefined && !possible.includes(mistake as T)) {
    throw new WalletError('invalid_request', `The mistake '${mistake}' can not be made with this request`)
  }
}
