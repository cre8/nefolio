export { getGlobalConfig, setGlobalConfig } from '@openid4vc/utils'
export { WalletError, type WalletErrorCode } from './error.ts'
export { createDecodeBudget, decodeFullLog, type FullLog } from './full-log.ts'
export { isFinalForRenewal } from './issuance.ts'
export { fetchImage, limitedFetch } from './limited-fetch.ts'
export {
  checkMistakesAllowed,
  ISSUANCE_MISTAKES,
  type IssuanceMistake,
  type Mistake,
  type MistakeResult,
  PRESENTATION_MISTAKES,
  type PresentationMistake,
} from './mistakes.ts'
export type { PresentationSelection } from './presentation.ts'
export type { LogAction, LogFlow, LogMessage, LogPart, LogStep, LogValue, ProtocolLog } from './protocol-log.ts'
export { needsRenewal } from './renewal.ts'
export { noTrustAnchors } from './trust.ts'
export { parseTrustSource, type TrustListCache, type TrustListState, TrustLists } from './trust-lists.ts'
export type * from './types.ts'
export { STATUS_LIST_PREFIX } from './validity.ts'
export { DEFAULT_CLIENT_ID, Wallet, type WalletOptions } from './wallet.ts'
