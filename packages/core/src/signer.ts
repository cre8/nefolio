import { base64url, bytesToString } from '@owf/identity-common'
import { WalletError } from './error.ts'
import type { CredentialFormats } from './format.ts'
import { MdocFormat } from './mdoc.ts'
import { createBindings, type PresentationSelection, selectedOptions, userClaims } from './presentation.ts'
import { SdJwtVcFormat } from './sd-jwt-vc.ts'
import type { KeyStore, PresentationRequest, Signer, WalletCrypto } from './types.ts'

/**
 * What the wallet signs without the user, to receive and renew credentials. A presentation is never one of these: an
 * SD-JWT VC is presented with a `kb+jwt`, and what is signed for an mdoc is not a JWT.
 */
const ISSUANCE_TYPES = ['openid4vci-proof+jwt', 'dpop+jwt', 'oauth-client-attestation-pop+jwt']

export interface SignerOptions {
  keys: KeyStore
  crypto: WalletCrypto
  /**
   * Has to throw unless the user confirmed this request with this selection, and has to accept a confirmation only once.
   * `confirmation` is what the client passed to `Wallet.approve`.
   */
  verifyConfirmation: (
    request: PresentationRequest,
    selection: PresentationSelection,
    confirmation: unknown
  ) => Promise<void>
}

/**
 * Decides what the keys of one user sign. It doesn't rely on the rest of the wallet for that, so that it can run apart
 * from it: it never signs bytes for a presentation that it is given, but creates them from the request that the user
 * confirmed.
 */
export function createSigner({ keys, crypto, verifyConfirmation }: SignerOptions): Signer {
  const formats: CredentialFormats = {
    'dc+sd-jwt': new SdJwtVcFormat({ keys, crypto, fetch: notUsed }),
    mso_mdoc: new MdocFormat({ keys, crypto }),
  }

  return {
    createKey: () => keys.create(),
    deleteKey: (keyId) => keys.delete(keyId),

    async signForIssuance(keyId, signingInput) {
      if (!isForIssuance(signingInput)) throw new Error('The signer only signs this for a confirmed presentation')
      return keys.sign(keyId, signingInput)
    },

    async approve(request, selection, confirmation) {
      await verifyConfirmation(request, selection, confirmation)
      const selected = selectedOptions(request.view, selection)
      const bindingFor = await createBindings(request, selected, crypto)
      const pending = new Set(selected)

      return {
        async present({ queryId, credentialId, encoded, keyId, claims }) {
          const entry = [...pending].find(
            (entry) => entry.queryId === queryId && entry.option.credentialId === credentialId
          )
          if (!entry) throw new Error('The user did not confirm to share this credential, or it was signed already')
          // Before anything else happens, so that it can't be signed twice at once
          pending.delete(entry)

          const { format, disclosedClaims } = entry.option
          const handler = formats[format]
          const disclosed = await handler.claims(await handler.present(encoded, claims))
          if (canonical(userClaims({ format, claims: disclosed })) !== canonical(disclosedClaims)) {
            throw new WalletError(
              'request_not_found',
              'The credential changed since it was shown. Open the request again'
            )
          }
          return handler.present(encoded, claims, bindingFor(queryId, keyId))
        },
      }
    },
  }
}

function isForIssuance(signingInput: Uint8Array): boolean {
  const [header, payload, ...rest] = bytesToString(signingInput).split('.')
  if (!header || !payload || rest.length > 0) return false
  try {
    const { typ, alg } = JSON.parse(bytesToString(base64url.decode(header)))
    return ISSUANCE_TYPES.includes(typ) && alg === 'ES256'
  } catch {
    return false
  }
}

/** As JSON, with the names in a fixed order. */
const canonical = (value: unknown) =>
  JSON.stringify(value, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
      : value
  )

const notUsed = async () => {
  throw new Error('The signer does not request anything')
}
