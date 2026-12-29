import { getAccessCertificateSubjectIdentifier, parseAccessCertificate } from '@owf/eudi-access-certificate'
import {
  decodeOpenid4vpRegistrationCertificate,
  type RegistrationCertificatePayload,
  verifyRegistrationCertificate,
} from '@owf/eudi-registration-certificate'
import { base64, type FetchCallback } from '@owf/identity-common'
import type { VerifyJwsCallback } from '@owf/jose'
import { createVerifyJws, leafJwk, type WalletFetch } from './callbacks.ts'
import { JOSE_ALGORITHMS } from './mdoc.ts'
import { localized } from './trust-lists.ts'
import type { RegistrationView, TrustPolicy, WalletCrypto } from './types.ts'

/**
 * Checks the registration certificate of a relying party (ETSI TS 119 475), which says what it told its registrar to
 * use the wallet for. Returns `undefined` when it sent none, which it is allowed to.
 */
export async function checkRegistration(options: {
  /** `verifier_info` of a request, or `issuer_info` of issuer metadata. */
  info: Parameters<typeof decodeOpenid4vpRegistrationCertificate>[0]
  /** The chain of the access certificate, which the registration certificate has to belong to. */
  x5c?: string[]
  /** Finds what the party does without having registered it. */
  findUnregistered: (payload: RegistrationCertificatePayload) => { message: string }[]
  trust: TrustPolicy
  fetch: WalletFetch
  crypto: WalletCrypto
}): Promise<RegistrationView | undefined> {
  const { info, x5c, trust, crypto } = options
  if (!info?.some(({ format }) => format === 'registration_cert')) return undefined
  if (!x5c?.[0]) return { valid: false, reason: 'It came without the access certificate it belongs to', issues: [] }

  const verifySignature = createVerifyJws(crypto)
  let untrusted: string | undefined
  const isTrusted = async (chain: string[]) => {
    const { trusted, reason } = await trust.evaluate({ role: 'registration', x5c: chain })
    if (!trusted) untrusted = `The registrar is not trusted. ${reason}`
    return trusted
  }
  const verifyJws: VerifyJwsCallback = async (signer, context) => {
    const result = await verifySignature(signer, context)
    if (!result.verified || (signer.method === 'x5c' && (await isTrusted(signer.x5c)))) return result
    return { verified: false }
  }

  try {
    const accessCertificateSub = getAccessCertificateSubjectIdentifier(parseAccessCertificate(x5c[0]))
    const registrationCertificate = decodeOpenid4vpRegistrationCertificate(info, { accessCertificateSub })
    if (!registrationCertificate) return undefined
    const { payload } = await verifyRegistrationCertificate({
      registrationCertificate,
      accessCertificateSub,
      callbacks: {
        fetch: options.fetch as unknown as FetchCallback<'statusList'>,
        verifyJws,
        verifyCose: async ({ x5chain, algorithm, toBeVerified, signature }) => {
          const chain = x5chain.map((certificate) => base64.encode(certificate))
          const alg = JOSE_ALGORITHMS[algorithm]
          const publicJwk = leafJwk(chain)
          if (!alg || !publicJwk) return false
          return (await crypto.verify({ alg, publicJwk, data: toBeVerified, signature })) && isTrusted(chain)
        },
      },
    })

    return {
      valid: true,
      name: payload.name,
      purpose: localized(payload.purpose) ?? localized(payload.srv_description?.[0]),
      privacyPolicy: payload.privacy_policy,
      issues: options.findUnregistered(payload).map(({ message }) => message),
    }
  } catch (error) {
    return { valid: false, reason: untrusted ?? (error as Error).message.split('\n')[0], issues: [] }
  }
}

/** What a party is called in its registration certificate, when that is valid. */
export const registeredName = (registration: RegistrationView | undefined) =>
  registration?.valid ? registration.name : undefined
