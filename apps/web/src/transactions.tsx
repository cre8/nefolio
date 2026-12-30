import { describeTransaction } from '@wallet/client'
import type { Transaction } from '@wallet/core'
import { Panel } from './ui.tsx'

/** What the user confirms or confirmed, such as a payment. */
export const Transactions = ({ transactions = [] }: { transactions?: Transaction[] }) =>
  transactions.map((transaction, index) => {
    const { title, headline, detail, rows } = describeTransaction(transaction)
    return (
      // biome-ignore lint/suspicious/noArrayIndexKey: the transactions of a request don't change
      <Panel key={index}>
        <h3 className="text-muted text-sm">{title}</h3>
        <p className="mt-1 break-words font-semibold text-2xl">{headline}</p>
        {detail && <p className="break-words text-lg">{detail}</p>}
        <dl className="mt-4 divide-y divide-line border-line border-t">
          {rows.map(({ label, value }) => (
            <div key={label} className="py-2.5 last:pb-0">
              <dt className="text-muted text-sm">{label}</dt>
              <dd className="break-words font-medium">{value}</dd>
            </div>
          ))}
        </dl>
      </Panel>
    )
  })
