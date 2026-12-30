import type { IssuerView } from '@wallet/core'

/**
 * An offer for a credential that the user picked at an issuer or in a catalog. Without a code, so they sign in there. An
 * issuer can have several servers to sign in at, and without `authorizationServer` the wallet chooses one.
 */
export function issuerOffer(
  { issuer, authorizationServer }: Pick<IssuerView, 'issuer'> & { authorizationServer?: string },
  configurationId: string
): string {
  const offer = {
    credential_issuer: issuer.identifier,
    credential_configuration_ids: [configurationId],
    ...(authorizationServer && { grants: { authorization_code: { authorization_server: authorizationServer } } }),
  }
  return `openid-credential-offer://?credential_offer=${encodeURIComponent(JSON.stringify(offer))}`
}
