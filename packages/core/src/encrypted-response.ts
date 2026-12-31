import { createOpenid4vpAuthorizationResponse, extractEncryptionJwkFromJwks } from '@openid4vc/openid4vp'
import { base64url } from '@owf/identity-common'
import { withErrorCode } from './error.ts'
import { encryptIsoMdocResponse, joinDocuments } from './iso-mdoc.ts'
import type { EncryptedResponse, IsoMdocRequest, OpenId4VpRequest, PresentationRequest, WalletCrypto } from './types.ts'

/** Responses that only the verifier can read. The signer creates them, so that the wallet never has what it signed. */

/** What a response is encrypted with. The wallet also tells it to verifiers, see `request-uri.ts`. */
export const RESPONSE_ENCRYPTION = { alg: ['ECDH-ES'], enc: ['A256GCM', 'A128GCM', 'A128CBC-HS256'] }

/** One presentation, and the same without a signature that is worth something. */
export interface SignedPresentation {
  queryId: string
  presentation: string
  unsigned: string
}

/** Requests that were saved before there was a second protocol are all for OpenID4VP. */
export const isIsoMdoc = <T extends PresentationRequest>(pending: T): pending is T & IsoMdocRequest =>
  pending.dcApi?.protocol === 'org-iso-mdoc'

const isJwtMode = ({ response_mode: mode }: OpenId4VpRequest['request']) =>
  mode === 'direct_post.jwt' || mode === 'dc_api.jwt'

/** Whether the verifier gets the response encrypted. With `org-iso-mdoc` that is always so. */
export const isEncrypted = (pending: PresentationRequest) => isIsoMdoc(pending) || isJwtMode(pending.request)

/** The key of the verifier the response is encrypted to, or `undefined` when the response is not encrypted. */
export function encryptionJwk(request: OpenId4VpRequest['request']) {
  const jwks = request.client_metadata?.jwks
  if (!isJwtMode(request) || !jwks) return undefined
  return extractEncryptionJwkFromJwks(jwks, { supportedAlgValues: RESPONSE_ENCRYPTION.alg })
}

/** The `vp_token`, with the presentations for each query. */
export function createVpToken(presentations: { queryId: string; presentation: string }[]): Record<string, string[]> {
  const vpToken = new Map<string, string[]>()
  for (const { queryId, presentation } of presentations) {
    vpToken.set(queryId, [...(vpToken.get(queryId) ?? []), presentation])
  }
  return Object.fromEntries(vpToken)
}

/** Encrypts all presentations for a request to the key in it. */
export async function encryptResponse(
  pending: PresentationRequest,
  presentations: SignedPresentation[],
  crypto: WalletCrypto
): Promise<EncryptedResponse> {
  const unsigned = presentations.map(({ queryId, unsigned }) => ({ queryId, presentation: unsigned }))
  return withErrorCode('unsupported', 'The response can not be encrypted', async () => {
    if (isIsoMdoc(pending)) {
      const { request, dcApi } = pending
      const documents = joinDocuments(presentations.map(({ presentation }) => presentation))
      return {
        response: await encryptIsoMdocResponse(documents, request, { origin: dcApi.origin, crypto }),
        content: base64url.encode(joinDocuments(unsigned.map(({ presentation }) => presentation))),
      }
    }

    const { request, dcApi } = pending
    // An mdoc presentation has signed the thumbprint of this key
    const jwk = encryptionJwk(request)
    if (!jwk) throw new Error('The request has no key for it')
    const { jarm } = await createOpenid4vpAuthorizationResponse({
      authorizationRequestPayload: request,
      origin: dcApi?.origin,
      authorizationResponsePayload: { vp_token: createVpToken(presentations) as Record<string, [string]> },
      jarm: {
        encryption: { nonce: base64url.encode(await crypto.generateRandom(16)), jwk },
        serverMetadata: {
          authorization_signing_alg_values_supported: [],
          authorization_encryption_alg_values_supported: RESPONSE_ENCRYPTION.alg,
          authorization_encryption_enc_values_supported: RESPONSE_ENCRYPTION.enc,
        },
      },
      callbacks: { encryptJwe: crypto.encryptJwe, signJws: notUsed, fetch: notUsed },
    })
    if (!jarm) throw new Error('The response was not encrypted')
    return {
      response: jarm.responseJwt,
      content: JSON.stringify({ vp_token: createVpToken(unsigned), state: request.state }),
    }
  })
}

const notUsed = async () => {
  throw new Error('An encrypted response is not signed, and nothing is requested for it')
}
