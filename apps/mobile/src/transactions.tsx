import { describeTransaction, type Transaction } from '@wallet/client'
import { View } from 'react-native'
import { Panel, Text } from './ui.tsx'

/** What the user confirms or confirmed, such as a payment. */
export const Transactions = ({ transactions = [] }: { transactions?: Transaction[] }) =>
  transactions.map((transaction, index) => {
    const { title, headline, detail, rows } = describeTransaction(transaction)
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
        {rows.map(({ label, value }) => (
          <View key={label}>
            <Text size="sm" color="muted">
              {label}
            </Text>
            <Text weight="500">{value}</Text>
          </View>
        ))}
      </Panel>
    )
  })
