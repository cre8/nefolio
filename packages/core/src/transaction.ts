import { parseTransactionData } from '@openid4vc/openid4vp'
import { base64url } from '@owf/identity-common'
import { z } from 'zod'
import { WalletError } from './error.ts'
import type { WalletCrypto } from './types.ts'

/**
 * What a user can confirm together with a presentation (OpenID4VP 1.0 Section 8.4). These are the types that every EUDI
 * wallet has to support. Any other type or parameter is refused, as the wallet could not explain it to the user.
 *
 * @see https://github.com/eu-digital-identity-wallet/eudi-doc-standards-and-technical-specifications/blob/main/docs/technical-specifications/ts12-electronic-payments-SCA-implementation-with-wallet.md
 */

const zText = z.string().min(1)
const zId = zText.max(36)
/** The text of TS12 has dates, and its JSON schemas have times. */
const zDate = z.union([z.iso.date(), z.iso.datetime({ offset: true })])
const zProvider = z.strictObject({ legal_name: zText, brand_name: zText, domain_name: zText })

const zPayment = z
  .strictObject({
    transaction_id: zId,
    date_time: zDate.optional(),
    payee: z.strictObject({ name: zText, id: zText, logo: z.url().optional(), website: z.url().optional() }),
    pisp: zProvider.optional(),
    execution_date: zDate.optional(),
    currency: z.string().regex(/^[A-Z]{3}$/),
    amount: z.number(),
    amount_estimated: z.boolean().optional(),
    amount_earmarked: z.boolean().optional(),
    sct_inst: z.boolean().optional(),
    recurrence: z
      .strictObject({
        start_date: zDate.optional(),
        end_date: zDate.optional(),
        number: z.int().optional(),
        frequency: z.enum([
          ...(['INDA', 'DAIL', 'WEEK', 'TOWK', 'TWMN', 'MNTH'] as const),
          ...(['TOMN', 'QUTR', 'FOMN', 'SEMI', 'YEAR', 'TYEA'] as const),
        ]),
        mit_options: z
          .strictObject({
            amount_variable: z.boolean().optional(),
            min_amount: z.number().optional(),
            max_amount: z.number().optional(),
            total_amount: z.number().optional(),
            initial_amount: z.number().optional(),
            initial_amount_number: z.int().optional(),
            apr: z.number().optional(),
          })
          .optional(),
      })
      .optional(),
  })
  .refine(({ execution_date, recurrence }) => !execution_date || !recurrence, {
    path: ['execution_date'],
    error: 'Not allowed for a recurring payment',
  })

const zLogin = z.strictObject({
  transaction_id: zId,
  date_time: zDate.optional(),
  service: zText.max(100).optional(),
  action: zText.max(140),
})

const zAccountAccess = z.strictObject({
  transaction_id: zId,
  date_time: zDate.optional(),
  aisp: zProvider.optional(),
  description: zText.optional(),
})

const zMandate = z
  .strictObject({
    transaction_id: zId,
    date_time: zDate.optional(),
    start_date: zDate.optional(),
    end_date: zDate.optional(),
    reference_number: zText.max(50).optional(),
    creditor_id: zText.max(50).optional(),
    purpose: zText.max(1000).optional(),
    payment_payload: zPayment.optional(),
  })
  .refine(({ purpose, payment_payload }) => purpose || payment_payload, {
    path: ['purpose'],
    error: 'Required without a payment',
  })

const entry = <Type extends string, Payload extends z.ZodType>(type: Type, payload: Payload) =>
  z.strictObject({
    type: z.literal(type),
    credential_ids: z.array(zText).min(1),
    transaction_data_hashes_alg: z.array(z.string()).optional(),
    payload,
  })

const zEntry = z.discriminatedUnion('type', [
  entry('urn:eudi:sca:payment:1', zPayment),
  entry('urn:eudi:sca:login_risk_transaction:1', zLogin),
  entry('urn:eudi:sca:account_access:1', zAccountAccess),
  entry('urn:eudi:sca:emandate:1', zMandate),
])
type Entry = z.infer<typeof zEntry>

export const TRANSACTION_TYPES: string[] = zEntry.options.map((option) => option.shape.type.value)

/** What the user confirms. */
export type Transaction = Entry extends infer Each
  ? Each extends { type: infer Type; payload: infer Payload }
    ? { type: Type; payload: Payload }
    : never
  : never

interface TransactionData {
  /** As it was sent, which is what is hashed. */
  encoded: string
  transaction: Transaction
  /** The credential queries that it can be confirmed with. */
  queryIds: string[]
}

const HASH_ALGORITHM = 'sha-256'

const invalid = (problem: string) => new WalletError('invalid_request', `The transaction is not valid: ${problem}`)

/** Reads the `transaction_data` of a request, and refuses what the wallet can't show or confirm. */
export function readTransactions(
  transactionData: string[] = [],
  queries: { id: string; format: string; require_cryptographic_holder_binding?: boolean }[]
): TransactionData[] {
  return parseTransactionData({ transactionData }).map(({ transactionData: decoded, encoded }) => {
    const { type } = decoded
    if (!TRANSACTION_TYPES.includes(type)) {
      throw new WalletError('unsupported', `The wallet does not know the transaction type '${type}', so it is refused`)
    }
    const { data, error } = zEntry.safeParse(decoded)
    if (!data) {
      throw invalid(error.issues.map(({ path, message }) => `${path.join('.')}: ${message}`).join(', '))
    }
    if (data.transaction_data_hashes_alg && !data.transaction_data_hashes_alg.includes(HASH_ALGORITHM)) {
      throw new WalletError('unsupported', `The transaction can only be confirmed with ${HASH_ALGORITHM}`)
    }

    const referenced = data.credential_ids.map((id) => {
      const query = queries.find((query) => query.id === id)
      if (!query) throw invalid(`The request does not ask for the credential '${id}'`)
      return query
    })
    // How an mdoc confirms something is up to its document type, and there is none yet that defines it
    const confirming = referenced.filter(({ format }) => format === 'dc+sd-jwt')
    if (confirming.length === 0) {
      throw new WalletError('unsupported', 'The wallet can only confirm a transaction with an SD-JWT VC')
    }
    // The key of the credential signs the transaction, so it has to be required (OpenID4VP 1.0 Appendix B.3)
    if (confirming.some((query) => query.require_cryptographic_holder_binding === false)) {
      throw invalid('It has to be confirmed with a key, but the request accepts a credential without one')
    }
    const queryIds = confirming.map(({ id }) => id)
    return { encoded, transaction: { type: data.type, payload: data.payload } as Transaction, queryIds }
  })
}

/** Leaves out the alternatives that a transaction can't be confirmed with, so that the user can't choose them. */
export function choicesFor(transactions: TransactionData[], choices: string[][][]): string[][][] {
  return transactions.reduce((choices, { queryIds }) => {
    const confirms = (alternative: string[]) => alternative.some((id) => queryIds.includes(id))
    // It is enough when one part of the request confirms it
    if (choices.some((alternatives) => alternatives.every(confirms))) return choices
    const index = choices.findIndex((alternatives) => alternatives.some(confirms))
    if (index < 0) throw invalid('It refers to a credential that is not needed for the request')
    return choices.map((alternatives, i) => (i === index ? alternatives.filter(confirms) : alternatives))
  }, choices)
}

/**
 * What the key binding JWT of each presentation has to contain. A transaction is confirmed with one credential, also when
 * it refers to several (OpenID4VP 1.0 Section 5.1). So a query that is for a transaction is never answered with several
 * credentials, also when it has `multiple`.
 */
export async function transactionClaims(
  transactions: TransactionData[],
  presentedIds: string[],
  options: { crypto: WalletCrypto; responseMode: string }
): Promise<Map<string, Record<string, unknown>>> {
  const { crypto, responseMode } = options
  const hashes = new Map<string, string[]>()
  for (const { encoded, queryIds } of transactions) {
    const queryId = queryIds.find((id) => presentedIds.includes(id))
    if (!queryId) throw new WalletError('no_matching_credential', 'No selected credential can confirm the transaction')
    const hash = base64url.encode(await crypto.hash(encoded, HASH_ALGORITHM))
    hashes.set(queryId, [...(hashes.get(queryId) ?? []), hash])
  }

  const claims = new Map<string, Record<string, unknown>>()
  for (const [queryId, transactionDataHashes] of hashes) {
    claims.set(queryId, {
      transaction_data_hashes: transactionDataHashes,
      transaction_data_hashes_alg: HASH_ALGORITHM,
      jti: base64url.encode(await crypto.generateRandom(16)),
      response_mode: responseMode,
      // The passkey, and what unlocked it. A passkey doesn't tell whether that was a fingerprint, a face or a PIN
      amr: [{ possession: 'other' }, { inherence: 'other' }],
    })
  }
  return claims
}
