import { useQuery } from '@tanstack/react-query'
import { displayOf, FORMAT_NAMES, issuerOffer, partyName, unwrap } from '@wallet/client'
import { api } from './api.ts'
import { CredentialCard } from './credential-card.tsx'
import { RequestError } from './protocol-log.tsx'
import { ErrorMessage, Panel, Sheet } from './ui.tsx'

/** The credentials that the user can pick, without a link of the issuer. */
export function CatalogSheet(props: {
  onPick: (offer: string) => void
  onClose: () => void
  pending: boolean
  error: Error | null
}) {
  const { onPick, onClose, pending, error } = props
  const catalogs = useQuery({ queryKey: ['catalogs'], queryFn: () => unwrap(api.catalogs.$get()) })

  return (
    <Sheet title="Add a credential" onClose={onClose} busy={pending} footer={error && <RequestError error={error} />}>
      {catalogs.isPending && <div className="aspect-[1.586] animate-pulse rounded-2xl bg-line" />}
      <ErrorMessage error={catalogs.error} />
      {catalogs.data?.length === 0 && (
        <p className="text-muted">This wallet has no catalog. Scan the QR code of an issuer instead.</p>
      )}
      {catalogs.data?.map(({ name, credentials, unavailable, error }, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: they are in the order of the settings, and names can be the same
        <section key={index} className="space-y-3">
          <h3 className="font-semibold">{name}</h3>
          {error && <p className="text-muted text-sm">{error}</p>}
          {/* Stacked like the credentials in the wallet */}
          <ul>
            {credentials.map((credential) => (
              <li
                key={`${credential.issuer.identifier} ${credential.configurationId} ${credential.authorizationServer}`}
                className="not-last:h-18"
              >
                <button
                  type="button"
                  aria-label={`${displayOf(credential).name}, ${FORMAT_NAMES[credential.format]}`}
                  disabled={pending}
                  onClick={() => onPick(issuerOffer(credential, credential.configurationId))}
                  className="block w-full rounded-2xl transition-transform hover:-translate-y-1.5 focus-visible:-translate-y-1.5 disabled:opacity-50"
                >
                  <CredentialCard {...credential} images={{ type: 'catalogs' }} issuer={partyName(credential.issuer)} />
                </button>
              </li>
            ))}
          </ul>
          {unavailable.length > 0 && (
            <Panel>
              <h4 className="font-semibold">Not available</h4>
              <ul className="mt-2 space-y-2">
                {unavailable.map(({ name, reason }, index) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: they are in the order of the catalog, and names can be the same
                  <li key={`${index} ${name}`} className="break-words">
                    <p className="font-medium">{name}</p>
                    <p className="text-muted text-sm">{reason}</p>
                  </li>
                ))}
              </ul>
            </Panel>
          )}
        </section>
      ))}
    </Sheet>
  )
}
