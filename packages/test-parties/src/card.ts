import { createHash } from 'node:crypto'

/**
 * A payment card, which is described by its type metadata (SD-JWT VC) and not by the metadata of the issuer. It can confirm
 * payments, but no logins (TS12).
 */

export const CARD_CLAIMS = { holder: 'Erika Mustermann', account_ending: '0130' }

export const LOGIN = {
  type: 'urn:eudi:sca:login_risk_transaction:1',
  credential_ids: ['pid'],
  payload: { transaction_id: 'login-1', service: 'Example Bank', action: 'Log in to online banking' },
}

/** The same transaction, to be confirmed with the card. */
export const withCard = <Transaction extends object>(transaction: Transaction) => ({
  ...transaction,
  credential_ids: ['card'],
})

const inBoth = (member: 'label' | 'value', en: string, de: string) => [
  { lang: 'en', [member]: en },
  { lang: 'de', [member]: de },
]

export function createCard(issuerUrl: string) {
  const vct = `${issuerUrl}/types/card`
  const account = `${issuerUrl}/types/account`
  const labels = `${issuerUrl}/types/card-labels`

  /** By the last part of their URL. A test can change them, and the next credential has the new hashes. */
  const documents: Record<string, Record<string, unknown>> = {
    account: {
      vct: account,
      name: 'Account',
      display: [{ locale: 'en', name: 'Not shown, as the card has its own' }],
      claims: [{ path: ['holder'], display: [{ locale: 'en', label: 'Account holder' }], sd: 'always' }],
    },
    'card-labels': {
      affirmative_action_label: inBoth('value', 'Pay now', 'Jetzt bezahlen'),
      denial_action_label: inBoth('value', 'Cancel', 'Abbrechen'),
      transaction_title: inBoth('value', 'Card payment', 'Kartenzahlung'),
      security_hint: inBoth(
        'value',
        'We never call you to ask for a payment.',
        'Wir rufen nie wegen einer Zahlung an.'
      ),
    },
    card: {
      vct,
      name: 'Payment card',
      extends: account,
      display: [
        {
          locale: 'en',
          name: 'Test payment card',
          description: 'Confirms payments',
          rendering: {
            simple: { background_color: '#065f46', text_color: '#ffffff', logo: { uri: `${issuerUrl}/logo.png` } },
          },
        },
        { locale: 'de', name: 'Test-Zahlungskarte' },
      ],
      claims: [{ path: ['account_ending'], display: [{ locale: 'en', label: 'Last digits' }], sd: 'always' }],
      category: 'urn:eu:europa:ec:eudi:sua:sca',
      transaction_data_types: {
        'urn:eudi:sca:payment:1': {
          schema: 'urn:eudi:sca:payment:1',
          claims: [
            { path: ['payload', 'transaction_id'], visualisation: 4, display: inBoth('label', 'Order', 'Bestellung') },
          ],
          ui_labels_uri: labels,
        },
      },
    },
  }

  const read = (name: string) => (Object.hasOwn(documents, name) ? JSON.stringify(documents[name]) : undefined)
  const integrityOf = (name: string) =>
    `sha256-${createHash('sha256')
      .update(read(name) ?? '')
      .digest('base64')}`

  return {
    vct,
    documents,
    read,
    /** What is in the credential next to the claims about the user. */
    signedClaims: () => ({
      vct,
      'vct#integrity': integrityOf('card'),
      transaction_data_types: {
        'urn:eudi:sca:payment:1': { 'ui_labels_uri#integrity': integrityOf('card-labels') },
      },
    }),
    dcqlQuery: {
      credentials: [
        {
          id: 'card',
          format: 'dc+sd-jwt',
          meta: { vct_values: [vct] },
          claims: [{ path: ['holder'] }, { path: ['account_ending'] }],
        },
      ],
    },
  }
}
