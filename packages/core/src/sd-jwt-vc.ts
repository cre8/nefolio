import { base64url, bytesToString, stringToBytes } from '@owf/identity-common'
import type { Jwk } from '@owf/jose'
import { SdJwtVcInstance } from '@sd-jwt/sd-jwt-vc'
import { leafJwk, type WalletFetch } from './callbacks.ts'
import { type ClaimQuery, presentationFrame } from './disclosure.ts'
import { WalletError } from './error.ts'
import type {
  CredentialFormat,
  CredentialInfo,
  IssuedCredential,
  OpenId4VpBinding,
  PresentationBinding,
} from './format.ts'
import { limitedFetch } from './limited-fetch.ts'
import type { KeyStore, WalletCrypto } from './types.ts'

/**
 * The key of an SD-JWT VC issuer that is identified by its `iss`, from the JWT VC Issuer Metadata.
 *
 * @see https://www.ietf.org/archive/id/draft-ietf-oauth-sd-jwt-vc-15.html#section-4
 */
async function fetchIssuerJwk(fetch: WalletFetch, issuer: unknown, kid: string | undefined): Promise<Jwk> {
  if (typeof issuer !== 'string') throw new WalletError('issuer_error', 'The credential does not identify its issuer')

  const url = new URL(issuer)
  url.pathname = `/.well-known/jwt-vc-issuer${url.pathname.replace(/\/$/, '')}`
  const metadata = await fetchJson(fetch, url.href)
  if (metadata.issuer !== issuer) {
    throw new WalletError('issuer_error', 'The JWT VC Issuer Metadata is for a different issuer')
  }

  const jwks = (metadata.jwks ?? (await fetchJson(fetch, String(metadata.jwks_uri)))) as { keys?: Jwk[] }
  const keys = jwks.keys ?? []
  const jwk = kid ? keys.find((key) => key.kid === kid) : keys.length === 1 ? keys[0] : undefined
  if (!jwk) throw new WalletError('issuer_error', 'The issuer does not publish the key the credential is signed with')
  return jwk
}

async function fetchJson(fetch: WalletFetch, url: string): Promise<Record<string, unknown>> {
  const response = await limitedFetch(fetch, url, { headers: { Accept: 'application/json' } })
  if (!response.ok) throw new WalletError('issuer_error', `Could not fetch ${url}: status ${response.status}`)
  return (await response.json()) as Record<string, unknown>
}

/** What the key binding JWT says, without the hash of the presentation. */
export const keyBindingClaims = ({ claims, clientId, nonce }: OpenId4VpBinding) => ({
  iat: Math.floor(Date.now() / 1000),
  ...claims,
  aud: clientId,
  nonce,
})

const decodeJson = (part: string) => JSON.parse(bytesToString(base64url.decode(part))) as Record<string, unknown>

export class SdJwtVcFormat implements CredentialFormat {
  private readonly options: { keys?: Pick<KeyStore, 'sign'>; crypto: WalletCrypto; fetch: WalletFetch }

  /** Without `keys` it can't sign, which is for the signer. */
  constructor(options: { keys?: Pick<KeyStore, 'sign'>; crypto: WalletCrypto; fetch: WalletFetch }) {
    this.options = options
  }

  private get hasher() {
    return this.options.crypto.hash
  }

  async verifyIssued(compact: string): Promise<IssuedCredential> {
    let x5c: string[] | undefined

    const instance = new SdJwtVcInstance({
      hasher: this.hasher,
      verifier: async (signingInput, signature) => {
        const [header = {}, payload = {}] = signingInput.split('.').map((part) => decodeJson(part))
        let publicJwk: Jwk | undefined
        if (Array.isArray(header.x5c)) {
          x5c = header.x5c as string[]
          publicJwk = leafJwk(x5c)
        } else {
          publicJwk = await fetchIssuerJwk(this.options.fetch, payload.iss, header.kid as string | undefined)
        }
        if (!publicJwk) return false
        return this.options.crypto.verify({
          alg: String(header.alg),
          publicJwk,
          data: stringToBytes(signingInput),
          signature: base64url.decode(signature),
        })
      },
    })

    // `validate` leaves out the status list, which says whether the credential is still valid, not whether it is genuine
    const { payload } = await instance.validate(compact)
    return {
      type: payload.vct,
      claims: payload as Record<string, unknown>,
      bound: payload.cnf !== undefined,
      holderJwk: (payload.cnf as { jwk?: Jwk } | undefined)?.jwk,
      x5c,
    }
  }

  inspect(compact: string): CredentialInfo {
    const [header = {}, payload = {}] = compact.split('.', 2).map((part) => decodeJson(part))
    const reference = (payload.status as { status_list?: { uri?: unknown; idx?: unknown } } | undefined)?.status_list
    return {
      x5c: Array.isArray(header.x5c) ? (header.x5c as string[]) : undefined,
      validUntil: typeof payload.exp === 'number' ? new Date(payload.exp * 1000) : undefined,
      status:
        typeof reference?.uri === 'string' && typeof reference.idx === 'number'
          ? { uri: reference.uri, idx: reference.idx }
          : undefined,
    }
  }

  async claims(compact: string): Promise<Record<string, unknown>> {
    return (await new SdJwtVcInstance({ hasher: this.hasher }).getClaims(compact)) as Record<string, unknown>
  }

  async present(compact: string, queries: ClaimQuery[], binding?: PresentationBinding): Promise<string> {
    if (binding?.type === 'org-iso-mdoc') throw new Error('An SD-JWT VC can not answer a request for mdocs')
    const instance = new SdJwtVcInstance({
      hasher: this.hasher,
      kbSignAlg: 'ES256',
      kbSigner: async (data) => {
        const { keys } = this.options
        if (!binding || !keys) throw new Error('No key to sign with')
        return base64url.encode(await keys.sign(binding.keyId, stringToBytes(data)))
      },
    })
    const frame = presentationFrame(await this.claims(compact), queries) as Parameters<typeof instance.present>[1]
    return instance.present(compact, frame, {
      kb: binding && { payload: keyBindingClaims(binding) },
    })
  }
}
