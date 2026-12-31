import { describeTransaction, type TransactionIssuer } from '@wallet/client'
import type { Transaction } from '@wallet/core'
import { Panel, Warning } from './ui.tsx'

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
        <h3 className="text-muted text-sm">{title}</h3>
        <p className="mt-1 break-words font-semibold text-2xl">{headline}</p>
        {detail && <p className="break-words text-lg">{detail}</p>}
        <dl className="mt-4 divide-y divide-line border-line border-t">
          {rows.map(({ label, value, issuerLabel }) => (
            <div key={label} className="py-2.5 last:pb-0">
              <dt className="text-muted text-sm">{label}</dt>
              <dd className="break-words font-medium">{value}</dd>
              {issuerLabel && <dd className="break-words text-muted text-sm">The issuer calls it “{issuerLabel}”</dd>}
            </div>
          ))}
        </dl>
        {(issuer?.title || issuer?.hint) && (
          <div className="mt-4 border-line border-t pt-2.5">
            <h4 className="text-muted text-sm">Note from the issuer of your credential</h4>
            {issuer.title && <p className="break-words text-sm">“{issuer.title}”</p>}
            {issuer.hint && <p className="break-words text-sm">“{issuer.hint}”</p>}
          </div>
        )}
        {issuer?.warning && (
          <div className="mt-4">
            <Warning>{issuer.warning}</Warning>
          </div>
        )}
      </Panel>
    )
  })
