import type { PresentationView, Transaction, TransactionType } from '@wallet/core'
import { expect, test } from 'vitest'
import { describeTransaction, presentationWords, transactionIssuers } from './transaction.ts'

const payee = { name: 'Example Shop', id: 'DE02100100109307118603' }
const payment = (payload: object) =>
  ({
    type: 'urn:eudi:sca:payment:1',
    payload: { transaction_id: 'order-4711', payee, currency: 'EUR', amount: 49.9, ...payload },
  }) as Transaction

test('describes a payment', () => {
  expect(describeTransaction(payment({ execution_date: '2027-01-02' }))).toEqual({
    title: 'Payment',
    headline: '€49.90',
    detail: 'to Example Shop',
    rows: [
      { label: 'Transaction ID', value: 'order-4711' },
      { label: 'Account or ID of the payee', value: payee.id },
      { label: 'Execution date', value: '2 January 2027' },
    ],
  })
})

test('does not round what is signed', () => {
  expect(describeTransaction(payment({ amount: 49.999 })).headline).toBe('€49.999')
  expect(describeTransaction(payment({ amount: 5000, currency: 'JPY' })).headline).toBe('JP¥5,000')
})

test('shows everything about a recurring payment', () => {
  const recurrence = { frequency: 'MNTH', number: 12, mit_options: { max_amount: 60, apr: 3.5, amount_variable: true } }
  const { title, detail, rows } = describeTransaction(payment({ recurrence, sct_inst: false }))
  expect([title, detail]).toEqual(['Recurring payment', 'to Example Shop, every month'])
  expect(rows).toEqual(
    expect.arrayContaining([
      { label: 'Number of payments', value: '12' },
      { label: 'Highest amount', value: '€60.00' },
      { label: 'Annual interest rate', value: '3.5 %' },
      { label: 'Amount can vary', value: 'Yes' },
      { label: 'Instant transfer', value: 'No' },
    ])
  )
})

test('describes a mandate with a payment', () => {
  const { payload } = payment({}) as Extract<Transaction, { type: 'urn:eudi:sca:payment:1' }>
  const mandate: Transaction = {
    type: 'urn:eudi:sca:emandate:1',
    payload: { transaction_id: 'm-1', purpose: 'Membership fees', payment_payload: payload },
  }
  expect(describeTransaction(mandate)).toMatchObject({
    headline: 'Membership fees',
    detail: '€49.90 to Example Shop',
    rows: [{ value: 'm-1' }, { value: 'order-4711' }, { value: payee.id }],
  })
})

test('asks for what the user does', () => {
  expect(presentationWords({}).approve).toBe('Share')
  expect(presentationWords({ transactions: [payment({})] })).toMatchObject({
    title: 'Confirm payment?',
    approve: 'Confirm',
  })
  expect(presentationWords({ transactions: [payment({}), payment({})] }).title).toBe('Confirm transactions?')
})

const labels = (path: string[], name: string): TransactionType => ({
  type: 'urn:eudi:sca:payment:1',
  title: [{ locale: 'en', name: 'Card payment' }],
  hint: [],
  claimLabels: [{ path: ['payload', ...path], names: [{ locale: 'en', name }] }],
})

test('adds what the issuer calls a value, next to the words of the wallet', () => {
  const { rows } = describeTransaction(payment({}), labels(['transaction_id'], 'Order'))
  expect(rows[0]).toEqual({ label: 'Transaction ID', value: 'order-4711', issuerLabel: 'Order' })
})

test('lets no label of the issuer change what matters most', () => {
  const plain = describeTransaction(payment({}))
  for (const path of [['amount'], ['currency'], ['payee', 'name']]) {
    expect(describeTransaction(payment({}), labels(path, 'Free of charge'))).toEqual(plain)
  }
})

const viewOf = (
  transactionTypes: Record<string, TransactionType[] | undefined>,
  queryIds = Object.keys(transactionTypes)
) =>
  ({
    transactions: [payment({})],
    transactionQueries: [queryIds],
    choices: [Object.keys(transactionTypes).map((id) => [id])],
    queries: Object.entries(transactionTypes).map(([queryId, types]) => ({
      queryId,
      options: [{ credentialId: `c-${queryId}`, name: queryId, transactionTypes: types }],
    })),
  }) as unknown as PresentationView

test('warns when the issuer does not allow the credential to confirm it, or says nothing', () => {
  const view = viewOf({ card: [labels([], '')], login: [], pid: undefined })
  const issuerOf = (choice: number) => transactionIssuers(view, { choices: [choice] })[0]
  expect(issuerOf(0)).toMatchObject({ title: 'Card payment', hint: undefined })
  expect(issuerOf(0)?.warning).toBeUndefined()
  expect(issuerOf(1)?.warning).toContain("doesn't allow it to confirm this (payment)")
  expect(issuerOf(2)?.warning).toContain("doesn't know whether the issuer")
})

test('keeps the warning readable, whatever the credential is called', () => {
  const view = viewOf({ card: [] })
  Object.assign(view.queries[0]?.options[0] ?? {}, {
    name: `\u202eCard${'\u0301'.repeat(40)}${'\n'.repeat(40)}${'x'.repeat(500)}`,
  })
  const warning = transactionIssuers(view, {})[0]?.warning ?? ''
  expect(warning).toMatch(/^The issuer of “Card\u0301{3} x+…” doesn't allow it/)
  expect(warning.length).toBeLessThan(200)
})

test('looks at the credential that is selected', () => {
  const view = viewOf({ card: [] })
  view.queries[0]?.options.push({ credentialId: 'other', name: 'Other', transactionTypes: [labels([], '')] } as never)
  expect(transactionIssuers(view, {})[0]?.warning).toBeDefined()
  expect(transactionIssuers(view, { selection: { card: 'other' } })[0]?.warning).toBeUndefined()
})
