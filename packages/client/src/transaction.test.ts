import type { Transaction } from '@wallet/core'
import { expect, test } from 'vitest'
import { describeTransaction, presentationWords } from './transaction.ts'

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
