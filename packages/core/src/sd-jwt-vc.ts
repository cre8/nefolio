import { base64url, bytesToString, stringToBytes } from '@owf/identity-common'
import type { Jwk } from '@owf/jose'
import { SdJwtVcInstance } from '@sd-jwt/sd-jwt-vc'
import { leafJwk, type WalletFetch } from './callbacks.ts'
import { type ClaimQuery, presentationFrame } from './disclosure.ts'
import { WalletError } from './error.ts'
import type { CredentialFormat, IssuedCredential, PresentationBinding } from './format.ts'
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
  const response = await fetch(url, { headers: { Accept: 'application/json' } }, { type: 'jwks' })
  if (!response.ok) throw new WalletError('issuer_error', `Could not fetch ${url}: status ${response.status}`)
  return (await response.json()) as Record<string, unknown>
}

const decodeJson = (part: string) => JSON.parse(bytesToString(base64url.decode(part))) as Record<string, unknown>

export class SdJwtVcFormat implements CredentialFormat {
  private readonly options: { keys: KeyStore; crypto: WalletCrypto; fetch: WalletFetch }

  constructor(options: { keys: KeyStore; crypto: WalletCrypto; fetch: WalletFetch }) {
    this.options = options
  }

  private get hasher() {
    return this.options.crypto.hash
  }

  async verifyIssued(compact: string, holderJwk: Jwk): Promise<IssuedCredential> {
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
    const cnfJwk = (payload.cnf as { jwk?: Jwk } | undefined)?.jwk
    if (cnfJwk?.x !== holderJwk.x || cnfJwk?.y !== holderJwk.y) {
      throw new WalletError('issuer_error', 'The credential is not bound to the key it was requested for')
    }
    return {
      type: payload.vct,
      claims: payload as Record<string, unknown>,
      issuer: typeof payload.iss === 'string' ? payload.iss : undefined,
      x5c,
    }
  }

  async claims(compact: string): Promise<Record<string, unknown>> {
    return (await new SdJwtVcInstance({ hasher: this.hasher }).getClaims(compact)) as Record<string, unknown>
  }

  async present(compact: string, queries: ClaimQuery[], binding?: PresentationBinding): Promise<string> {
    const instance = new SdJwtVcInstance({
      hasher: this.hasher,
      kbSignAlg: 'ES256',
      kbSigner: async (data) => {
        if (!binding) throw new Error('No key to sign with')
        return base64url.encode(await this.options.keys.sign(binding.keyId, stringToBytes(data)))
      },
    })
    const frame = presentationFrame(await this.claims(compact), queries) as Parameters<typeof instance.present>[1]
    return instance.present(compact, frame, {
      kb: binding && {
        payload: { iat: Math.floor(Date.now() / 1000), aud: binding.clientId, nonce: binding.nonce },
      },
    })
  }
}
