import type {
  PresentationOption,
  PresentationSelection,
  PresentationView,
  RequestView,
  Transaction,
  TransactionType,
} from '@wallet/core'
import { plainText } from '@wallet/core/display'
import { claimLabel, claimText, issuerLabel, issuerText } from './format.ts'
import { selectedFor } from './selection.ts'

type Payment = Extract<Transaction, { type: 'urn:eudi:sca:payment:1' }>['payload']

export interface TransactionDescription {
  title: string
  /** What matters most, such as the amount. */
  headline: string
  detail?: string
  /** Everything else that is confirmed. Nothing may be left out, as the user signs it. */
  rows: TransactionRow[]
}

export interface TransactionRow {
  label: string
  value: string
  /** What the issuer of the credential calls it. Only shown next to the `label`, as it can say anything. */
  issuerLabel?: string
}

const LABELS: Record<string, string> = {
  transaction_id: 'Transaction ID',
  date_time: 'Requested at',
  'payee.name': 'Payee',
  'payee.id': 'Account or ID of the payee',
  'payee.logo': 'Logo of the payee',
  'payee.website': 'Website of the payee',
  'pisp.legal_name': 'Payment service',
  'pisp.brand_name': 'Brand of the payment service',
  'pisp.domain_name': 'Domain of the payment service',
  'aisp.legal_name': 'Account information service',
  'aisp.brand_name': 'Brand of the service',
  'aisp.domain_name': 'Domain of the service',
  amount_estimated: 'Amount is an estimate',
  amount_earmarked: 'Amount is reserved now',
  sct_inst: 'Instant transfer',
  'recurrence.start_date': 'First payment',
  'recurrence.end_date': 'Last payment',
  'recurrence.number': 'Number of payments',
  'recurrence.frequency': 'Repeats',
  'recurrence.mit_options.amount_variable': 'Amount can vary',
  'recurrence.mit_options.min_amount': 'Lowest amount',
  'recurrence.mit_options.max_amount': 'Highest amount',
  'recurrence.mit_options.total_amount': 'Total amount',
  'recurrence.mit_options.initial_amount': 'Amount at the start',
  'recurrence.mit_options.initial_amount_number': 'Payments with the amount at the start',
  'recurrence.mit_options.apr': 'Annual interest rate',
  start_date: 'Valid from',
  end_date: 'Valid until',
  reference_number: 'Mandate reference',
  creditor_id: 'Creditor ID',
}

const FREQUENCIES: Record<NonNullable<Payment['recurrence']>['frequency'], string> = {
  INDA: 'Several times a day',
  DAIL: 'Every day',
  WEEK: 'Every week',
  TOWK: 'Every two weeks',
  TWMN: 'Twice a month',
  MNTH: 'Every month',
  TOMN: 'Every two months',
  QUTR: 'Every three months',
  FOMN: 'Every four months',
  SEMI: 'Twice a year',
  YEAR: 'Every year',
  TYEA: 'Every two years',
}

/** Never rounded: the user has to see what is signed. */
function money(amount: number, currency: string): string {
  const format = new Intl.NumberFormat('en-GB', { style: 'currency', currency, maximumFractionDigits: 20 })
  return format.format(amount)
}

function valueText(path: string, value: unknown, currency?: string): string {
  const name = path.split('.').at(-1) ?? ''
  if (typeof value === 'number') {
    if (name === 'apr') return `${value} %`
    return currency && (name === 'amount' || name.endsWith('_amount')) ? money(value, currency) : String(value)
  }
  if (name === 'frequency') return FREQUENCIES[value as keyof typeof FREQUENCIES] ?? String(value)
  if (name === 'logo' && String(value).startsWith('data:')) return 'Included'
  if ((name === 'date_time' || name.endsWith('_date')) && String(value).includes('T')) {
    return new Date(String(value)).toLocaleString('en-GB', { dateStyle: 'long', timeStyle: 'short' })
  }
  return claimText(value)
}

/** `root` is where the payload is in the transaction, for the labels of the issuer. */
interface RowOptions {
  issuer?: TransactionType
  root?: string[]
  currency?: string
}

function rowsOf(payload: object, shown: string[], options: RowOptions, parents: string[] = []): TransactionRow[] {
  const { issuer, root = ['payload'], currency } = options
  return Object.entries(payload).flatMap(([name, value]): TransactionRow[] => {
    const path = [...parents, name].join('.')
    if (value === undefined || shown.includes(path)) return []
    if (typeof value === 'object') return rowsOf(value, shown, options, [...parents, name])
    const theirs = issuerLabel(issuer?.claimLabels, [...root, ...parents, name])
    return [
      {
        label: LABELS[path] ?? claimLabel(name),
        value: valueText(path, value, currency),
        ...(theirs ? { issuerLabel: theirs } : {}),
      },
    ]
  })
}

function describePayment(payload: Payment, options: RowOptions) {
  const { amount, currency, payee, recurrence } = payload
  const repeats = recurrence ? `, ${FREQUENCIES[recurrence.frequency].toLowerCase()}` : ''
  return {
    headline: money(amount, currency),
    detail: `to ${payee.name}${repeats}`,
    rows: rowsOf(payload, ['amount', 'currency', 'payee.name', 'recurrence.frequency'], { ...options, currency }),
  }
}

/** The wallet says itself what is confirmed. `issuer` only adds what the issuer calls the other values. */
export function describeTransaction({ type, payload }: Transaction, issuer?: TransactionType): TransactionDescription {
  const options = { issuer }
  switch (type) {
    case 'urn:eudi:sca:payment:1':
      return { title: payload.recurrence ? 'Recurring payment' : 'Payment', ...describePayment(payload, options) }
    case 'urn:eudi:sca:login_risk_transaction:1':
      return {
        title: 'Action',
        headline: payload.action,
        detail: payload.service,
        rows: rowsOf(payload, ['action', 'service'], options),
      }
    case 'urn:eudi:sca:account_access:1':
      return {
        title: 'Account access',
        headline: payload.description ?? 'Access to your account',
        detail: payload.aisp && `for ${payload.aisp.brand_name}`,
        rows: rowsOf(payload, ['description', 'aisp.brand_name'], options),
      }
    case 'urn:eudi:sca:emandate:1': {
      const { payment_payload, purpose, ...mandate } = payload
      const payment =
        payment_payload && describePayment(payment_payload, { issuer, root: ['payload', 'payment_payload'] })
      const detail = payment && purpose ? `${payment.headline} ${payment.detail}` : payment?.detail
      return {
        title: 'Mandate',
        headline: purpose ?? payment?.headline ?? '',
        detail,
        rows: [...rowsOf(mandate, [], options), ...(payment?.rows ?? [])],
      }
    }
  }
}

/** What the issuer of the credential that confirms a transaction says about it. */
export interface TransactionIssuer {
  type?: TransactionType
  title?: string
  hint?: string
  /** Shown before the user confirms, when the credential may not be meant for this. */
  warning?: string
}

function issuerOf(transaction: Transaction, option: PresentationOption): TransactionIssuer {
  const { transactionTypes } = option
  // The issuer chose the name, and must not be able to change what the warning says with it
  const name = plainText(option.name, 60)
  const kind = describeTransaction(transaction).title.toLowerCase()
  if (!transactionTypes) {
    return {
      warning: `The wallet doesn't know whether the issuer of “${name}” allows it to confirm this. The verifier may not accept it.`,
    }
  }
  const type = transactionTypes.find((other) => other.type === transaction.type)
  if (!type) {
    return {
      warning: `The issuer of “${name}” doesn't allow it to confirm this (${kind}). The verifier will probably not accept it.`,
    }
  }
  return { type, title: issuerText(type.title), hint: issuerText(type.hint) }
}

/** For each transaction of a request, by the credential that confirms it with this selection. */
export function transactionIssuers(
  { transactions = [], transactionQueries = [], queries, choices: alternatives }: PresentationView,
  { selection = {}, choices = [] }: Pick<PresentationSelection, 'selection' | 'choices'>
): (TransactionIssuer | undefined)[] {
  const presented = new Set(alternatives.flatMap((queryIds, index) => queryIds[choices[index] ?? 0] ?? []))
  return transactions.map((transaction, index) => {
    // The same one as in the wallet: the first that is presented
    const queryId = transactionQueries[index]?.find((id) => presented.has(id))
    const query = queries.find((query) => query.queryId === queryId)
    const [option] = query ? selectedFor(query, selection) : []
    return option && issuerOf(transaction, option)
  })
}

/** The words for a presentation: with a transaction the user does more than sharing data. */
export function presentationWords({ transactions = [] }: Partial<Extract<RequestView, { type: 'presentation' }>>) {
  const [first] = transactions
  if (!first) return { title: 'Share your data?', approve: 'Share' }
  const single = transactions.length === 1 ? describeTransaction(first).title.toLowerCase() : 'transactions'
  return { title: `Confirm ${single}?`, approve: 'Confirm' }
}
