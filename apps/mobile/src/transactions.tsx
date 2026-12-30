import { describeTransaction, type Transaction, type TransactionIssuer } from '@wallet/client'
import { View } from 'react-native'
import { Notice, Panel, Text } from './ui.tsx'

/**
 * What the user confirms or confirmed, such as a payment. `issuers` is what the issuer of the credential says about each,
 * which is always marked as such: it could else change what the user reads about the payment.
 */
export const Transactions = (props: { transactions?: Transaction[]; issuers?: (TransactionIssuer | undefined)[] }) =>
  props.transactions?.map((transaction, index) => {
    const issuer = props.issuers?.[index]
    const { title, headline, detail, rows } = describeTransaction(transaction, issuer?.type)
    return (
      // biome-ignore lint/suspicious/noArrayIndexKey: the transactions of a request don't change
      <Panel key={index}>
        <View>
          <Text size="sm" color="muted">
            {title}
          </Text>
          <Text size="2xl" weight="600">
            {headline}
          </Text>
          {detail && <Text size="lg">{detail}</Text>}
        </View>
        {rows.map(({ label, value, issuerLabel }) => (
          <View key={label}>
            <Text size="sm" color="muted">
              {label}
            </Text>
            <Text weight="500">{value}</Text>
            {issuerLabel && (
              <Text size="sm" color="muted">
                The issuer calls it “{issuerLabel}”
              </Text>
            )}
          </View>
        ))}
        {(issuer?.title || issuer?.hint) && (
          <View>
            <Text size="sm" color="muted">
              Note from the issuer of your credential
            </Text>
            {issuer.title && <Text size="sm">“{issuer.title}”</Text>}
            {issuer.hint && <Text size="sm">“{issuer.hint}”</Text>}
          </View>
        )}
        {issuer?.warning && <Notice color="warn">{issuer.warning}</Notice>}
      </Panel>
    )
  })
