import { base64url, bytesToString } from '@owf/identity-common'
import { encryptResponse, isEncrypted, type SignedPresentation } from './encrypted-response.ts'
import { WalletError } from './error.ts'
import type { CredentialFormats } from './format.ts'
import { MdocFormat } from './mdoc.ts'
import { checkMistake, checkMistakesAllowed, presentationMistakes } from './mistakes.ts'
import { createBindings, type PresentationSelection, selectedOptions, userClaims } from './presentation.ts'
import { SdJwtVcFormat } from './sd-jwt-vc.ts'
import type { CopyToPresent, KeyStore, PresentationRequest, Signer, WalletCrypto } from './types.ts'
import { changeClaim, presentWrongly } from './wrong-presentation.ts'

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
  /** Make a mistake that the user chose and confirmed, to test a verifier. By default the signer refuses that. */
  allowMistakes?: boolean
}

/**
 * Decides what the keys of one user sign. It doesn't rely on the rest of the wallet for that, so that it can run apart
 * from it: it never signs bytes for a presentation that it is given, but creates them from the request that the user
 * confirmed.
 */
export function createSigner({ keys, crypto, verifyConfirmation, allowMistakes }: SignerOptions): Signer {
  const createFormats = (keys: Pick<KeyStore, 'sign'>): CredentialFormats => ({
    'dc+sd-jwt': new SdJwtVcFormat({ keys, crypto, fetch: notUsed }),
    mso_mdoc: new MdocFormat({ keys, crypto }),
  })
  const formats = createFormats(keys)

  return {
    createKey: () => keys.create(),
    deleteKey: (keyId) => keys.delete(keyId),

    async signForIssuance(keyId, signingInput) {
      if (!isForIssuance(signingInput)) throw new Error('The signer only signs this for a confirmed presentation')
      return keys.sign(keyId, signingInput)
    },

    async approve(request, chosen, confirmation) {
      // A copy, so that nothing in it can change after the confirmation, such as the key to encrypt to
      const confirmed = structuredClone(request)
      const selection = structuredClone(chosen)
      const { mistake } = selection
      checkMistakesAllowed(mistake, allowMistakes)
      await verifyConfirmation(confirmed, selection, confirmation)
      const selected = selectedOptions(confirmed.view, selection)
      const mistakesWith = (entry: (typeof selected)[number]) => presentationMistakes(confirmed, entry)
      checkMistake(mistake, { allowed: allowMistakes, possible: selected.flatMap(mistakesWith) })
      const bindingFor = await createBindings(confirmed, selected, crypto)
      const encrypted = isEncrypted(confirmed)
      const pending = new Set(selected)

      /** Before anything else happens with it, so that it can't be signed twice at once. */
      const take = ({ queryId, credentialId }: CopyToPresent) => {
        const entry = [...pending].find(
          (entry) => entry.queryId === queryId && entry.option.credentialId === credentialId
        )
        if (!entry) throw new Error('The user did not confirm to share this credential, or it was signed already')
        pending.delete(entry)
        return entry
      }

      async function sign(
        entry: ReturnType<typeof take>,
        { queryId, encoded, keyId, claims }: CopyToPresent
      ): Promise<SignedPresentation> {
        const { format, disclosedClaims, unbound } = entry.option
        if (keyId === undefined && !unbound) throw new Error('The credential has a key, so it has to be proven')
        const handler = formats[format]
        let unsigned = await handler.present(encoded, claims)
        const disclosed = await handler.claims(unsigned)
        if (canonical(userClaims({ format, claims: disclosed })) !== canonical(disclosedClaims)) {
          throw new WalletError(
            'request_not_found',
            'The credential changed since it was shown. Open the request again'
          )
        }
        // Only after the check of the claims, so that a mistake can't be used to share others
        const made = mistake && mistakesWith(entry).includes(mistake) ? mistake : undefined
        if (made === 'changed_claim') unsigned = changeClaim(format, unsigned)
        if (keyId === undefined) return { queryId, presentation: unsigned, unsigned }
        const binding = bindingFor(queryId, keyId)
        const presentation = made
          ? await presentWrongly(made, { format, encoded, claims, binding, keys, crypto, createFormats })
          : await handler.present(encoded, claims, binding)
        return {
          queryId,
          presentation,
          // What the proof of an SD-JWT VC says is worth to log
          unsigned: format === 'mso_mdoc' ? unsigned : presentation.replace(/[^.~]+$/, 'withheld'),
        }
      }

      return {
        mistake,

        async present(copy) {
          if (encrypted) throw new Error('The signer only gives out the encrypted response for this request')
          return (await sign(take(copy), copy)).presentation
        },

        async respond(copies) {
          if (!encrypted) throw new Error('The response for this request is not encrypted')
          const taken = copies.map((copy) => ({ copy, entry: take(copy) }))
          if (taken.length === 0 || pending.size > 0) {
            throw new Error('The response needs all credentials that the user confirmed to share')
          }
          const presentations: SignedPresentation[] = []
          for (const { copy, entry } of taken) presentations.push(await sign(entry, copy))
          return encryptResponse(confirmed, presentations, crypto)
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
