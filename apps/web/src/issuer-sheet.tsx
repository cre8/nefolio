import { displayOf, FORMAT_NAMES, UNBOUND_HINT } from '@wallet/client'
import type { IssuerView } from '@wallet/core'
import { RequestError } from './protocol-log.tsx'
import { OpenRow, Panel, Party, Sheet } from './ui.tsx'

/** What the user can get from an issuer that they entered the address of. */
export function IssuerSheet(props: {
  view: IssuerView
  onPick: (configurationId: string) => void
  onClose: () => void
  pending: boolean
  error: Error | null
}) {
  const { view, onPick, onClose, pending, error } = props
  const { issuer, credentials, unsupported } = view

  return (
    <Sheet
      title="What do you want to add?"
      onClose={onClose}
      busy={pending}
      footer={error && <RequestError error={error} />}
    >
      <Party label="Issuer" party={issuer} />
      <Panel>
        <h3 className="font-semibold">Credentials</h3>
        {credentials.length === 0 && (
          <p className="mt-1 text-muted text-sm">This issuer has no credential that this wallet supports.</p>
        )}
        <div className="divide-y divide-line">
          {credentials.map(({ configurationId, name, format, display, unbound }) => (
            <OpenRow
              key={configurationId}
              title={displayOf({ name, display }).name}
              detail={unbound ? `${FORMAT_NAMES[format]} · ${UNBOUND_HINT}` : FORMAT_NAMES[format]}
              onClick={() => !pending && onPick(configurationId)}
            />
          ))}
        </div>
      </Panel>
      {unsupported.length > 0 && (
        <Panel>
          <h3 className="font-semibold">Not supported by this wallet</h3>
          <ul className="mt-2 space-y-2">
            {unsupported.map(({ configurationId, name, reason }) => (
              <li key={configurationId} className="break-words">
                <p className="font-medium">{name}</p>
                <p className="text-muted text-sm">{reason}</p>
              </li>
            ))}
          </ul>
        </Panel>
      )}
    </Sheet>
  )
}
