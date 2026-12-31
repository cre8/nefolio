import type {
  HistoryEntry,
  Mistake,
  MistakeResult,
  OfferView,
  PresentationSelection,
  PresentationView,
} from '@wallet/core'
import { selectedFor } from './selection.ts'

export const MISTAKES_TITLE = 'Test a mistake'
export const MISTAKES_HINT =
  'For those who test an issuer or a verifier. The wallet does one thing wrong in this request, and the other side has to refuse it. Use a new request for each mistake.'
export const NO_MISTAKE = 'No mistake'

/** What the wallet does wrong, for the user who picks it. docs/testing.md has the same list with the specifications. */
const MISTAKES: Record<Mistake, { name: string; detail: string }> = {
  wrong_nonce: {
    name: 'Wrong nonce',
    detail: 'The proof of the key is for a random nonce, not for the one of the request.',
  },
  wrong_audience: { name: 'Wrong audience', detail: 'The proof of the key is for a verifier that does not exist.' },
  old_key_binding: { name: 'Old key binding', detail: 'The proof of the key was made a day ago.' },
  expired_key_binding: { name: 'Expired key binding', detail: 'The proof of the key expired an hour ago.' },
  future_key_binding: { name: 'Key binding from the future', detail: 'The proof of the key is dated a day ahead.' },
  wrong_key: { name: 'Wrong key', detail: 'Another key than the one of the credential signs.' },
  no_key_binding: { name: 'No key binding', detail: 'The proof of the key is left out.' },
  changed_claim: { name: 'Changed data', detail: 'One value is not what the issuer signed.' },
  wrong_transaction_data: {
    name: 'Wrong transaction',
    detail: 'What is signed is for another transaction than the one that you see.',
  },
  wrong_session_transcript: {
    name: 'Wrong session transcript',
    detail: 'The signature of the device is for another request.',
  },
  wrong_proof_nonce: { name: 'Wrong nonce in the proof', detail: 'The proof of the key has a random nonce.' },
  missing_proof_nonce: { name: 'No nonce in the proof', detail: 'The proof of the key has no nonce.' },
  expired_proof: { name: 'Old proof', detail: 'The proof of the key was made a day ago.' },
  wrong_proof_key: { name: 'Proof by another key', detail: 'Another key signs the proof than the one that is in it.' },
  wrong_dpop_proof: {
    name: 'Wrong DPoP proof',
    detail: 'Another key signs the DPoP proof than the one that is in it.',
  },
  expired_wallet_attestation: {
    name: 'Expired wallet attestation',
    detail: 'The attestation of the wallet expired an hour ago.',
  },
  revoked_wallet_attestation: {
    name: 'Revoked wallet attestation',
    detail: 'The status list of the wallet provider says that this wallet was revoked.',
  },
  wrong_pkce_verifier: {
    name: 'Wrong PKCE verifier',
    detail: 'The code verifier is not the one that signing in was started with.',
  },
}
/** Also for one that a newer server knows. */
export const mistakeName = (mistake: Mistake): string => MISTAKES[mistake]?.name ?? mistake
export const mistakeDetail = (mistake: Mistake): string | undefined => MISTAKES[mistake]?.detail

/** The mistakes that can be made with what the user selected. */
export function possibleMistakes(
  request: OfferView | PresentationView,
  { selection = {}, choices = [] }: PresentationSelection = {}
): Mistake[] {
  if (request.type === 'offer') return request.mistakes ?? []
  if (!request.satisfiable) return []
  const chosen = new Set(request.choices.flatMap((alternatives, index) => alternatives[choices[index] ?? 0] ?? []))
  const options = request.queries
    .filter(({ queryId }) => chosen.has(queryId))
    .flatMap((query) => selectedFor(query, selection))
  return [...new Set(options.flatMap(({ mistakes = [] }) => mistakes))]
}

export interface MistakeVerdict {
  title: string
  detail: string
  /** `finding` when the other side should not have accepted it. */
  kind: 'finding' | 'expected' | 'unknown'
}

/** What came of a mistake. `party` is who it was tested on. */
export function describeMistake({ type, outcome }: MistakeResult, party = 'The other side'): MistakeVerdict {
  const tested = `You tested: ${mistakeName(type)}.`
  if (outcome === 'accepted') {
    return { kind: 'finding', title: 'The mistake was accepted', detail: `${tested} ${party} should have refused it.` }
  }
  if (outcome === 'refused') {
    return { kind: 'expected', title: 'The mistake was refused, as it should be', detail: tested }
  }
  const detail = `${tested} The wallet can't tell whether it was accepted. Look at what the other side says.`
  return { kind: 'unknown', title: 'Sent with a mistake', detail }
}

/** What came of the mistake in a request that failed, if one was made. See `unwrap`. */
export const mistakeOf = (error: Error | null): MistakeResult | undefined =>
  (error as { mistake?: MistakeResult } | null)?.mistake

const OUTCOMES = { accepted: 'accepted', refused: 'refused', unknown: 'unclear' }
/** For the title of a sheet, or in front of the name of the mistake. */
export const mistakeTitle = ({ outcome }: MistakeResult): string => `Mistake ${OUTCOMES[outcome] ?? outcome}`

/** For the list of the activity. The outcome comes first, as a phone cuts off the end. */
export const mistakeNote = ({ mistake }: HistoryEntry): string | undefined =>
  mistake && `${mistakeTitle(mistake)}: ${mistakeName(mistake.type)}`

/** How an entry is marked: `bad` when something went wrong. That a mistake was refused is not, and `unclear` when nobody knows. */
export function markOf({ status, mistake }: HistoryEntry): 'bad' | 'unclear' | undefined {
  if (mistake?.outcome === 'unknown') return 'unclear'
  return (mistake ? mistake.outcome === 'accepted' : status === 'failed') ? 'bad' : undefined
}
