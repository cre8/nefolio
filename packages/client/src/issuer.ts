import type { IssuerView } from '@wallet/core'

/** An offer for a credential that the user picked at an issuer. Without grants, so they sign in there. */
export function issuerOffer({ issuer }: Pick<IssuerView, 'issuer'>, configurationId: string): string {
  const offer = { credential_issuer: issuer.identifier, credential_configuration_ids: [configurationId] }
  return `openid-credential-offer://?credential_offer=${encodeURIComponent(JSON.stringify(offer))}`
}
