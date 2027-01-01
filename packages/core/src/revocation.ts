import { createFetcher } from '@openid4vc/utils'
import { base64, bytesToString } from '@owf/identity-common'
import { type Crl, checkRevocation, parseCrl } from '@owf/x509'
import type { WalletFetch } from './callbacks.ts'
import { type ChainLink, createSignatureVerifier } from './certificate-chain.ts'
import type { TrustListCache, TrustListState } from './trust-lists.ts'
import type { WalletCrypto } from './types.ts'

const CRL_DISTRIBUTION_POINTS = '2.5.29.31'

/** Also after a failure. Short, as someone who revokes a certificate for a test wants to see what the wallet does. */
const REFRESH_MS = 5 * 60 * 1000
/** It is parsed for every check, which takes half a second for this size. A row of Cloudflare D1 can have 2 MB. */
const MAX_BYTES = 512 * 1024
/** For the whole chain. The user waits for it, so a server that doesn't answer must not take long. */
const TIMEOUT_MS = 5000
const MAX_REQUESTS = 6
/**
 * For the whole chain, also of those in the cache, as each is parsed for every check. One is parsed twice
 * when the new version can't be read and the last one is used.
 */
const MAX_CRLS = 6

interface Limits {
  signal: AbortSignal
  requests: number
  crls: number
  maxBytes: number
}

/** Neither is set when no certificate was revoked, or when none names a CRL. */
export interface Revocation {
  /** Which certificate was revoked. */
  revoked?: string
  /** Why it is not known for all certificates that name a CRL. */
  unchecked?: string
}

/**
 * Checks the certificates of a chain against the certificate revocation lists (CRL) that they name. Only for a chain
 * that leads to a trust anchor, as anyone else could make the wallet request any URL. OCSP is not supported.
 */
export function createRevocationCheck(options: { cache: TrustListCache; fetch: WalletFetch; crypto: WalletCrypto }) {
  const { cache } = options
  const verifier = createSignatureVerifier(options.crypto)

  async function download(url: string, limits: Limits): Promise<Crl> {
    // CRLs are usually named with http, as they are signed. But the wallet may only be able to use https, and most
    // servers offer both
    const urls = [...new Set([url.replace(/^http:/i, 'https:'), url])]
    const fetchLimits = { maxResponseBytes: limits.maxBytes }
    const fetchCrl = createFetcher({ fetch: options.fetch, fetchLimits }, 'jwks')
    let failure: unknown
    for (const candidate of urls) {
      if (limits.requests-- <= 0) break
      try {
        const response = await fetchCrl(candidate, { signal: limits.signal })
        if (!response.ok) throw new Error(`The server returned status ${response.status}`)
        const bytes = new Uint8Array(await response.arrayBuffer())
        return parseCrl(bytes[0] === '-'.charCodeAt(0) ? bytesToString(bytes) : bytes)
      } catch (error) {
        failure ??= error
      }
    }
    throw failure
  }

  /** The last version that could be loaded. It is not verified yet, and may be outdated. */
  async function load(url: string, limits: Limits): Promise<Crl | undefined> {
    // Apart, so that one that is only too large for the lower limit doesn't count as failed for the others
    const key = `${limits.maxBytes < MAX_BYTES ? 'crl-limited' : 'crl'}:${url}`
    const cached = await cache.get(key)
    const isDue = !cached || Date.now() - cached.checkedAt >= REFRESH_MS
    if (isDue && limits.requests > 0 && !limits.signal.aborted) {
      const state: TrustListState = { url: key, checkedAt: Date.now(), crl: cached?.crl }
      try {
        const crl = await download(url, limits)
        await cache.put({ ...state, crl: base64.encode(crl.der) })
        return crl
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        console.warn(`Could not load the CRL ${url}: ${message}`)
        await cache.put({ ...state, error: message })
      }
    }
    return cached?.crl ? parseCrl(cached.crl) : undefined
  }

  async function checkLink({ certificate, issuer }: ChainLink, limits: Limits): Promise<Revocation> {
    if (!certificate.extensions.some(({ oid }) => oid === CRL_DISTRIBUTION_POINTS)) return {}
    if (!issuer) return { unchecked: 'the trust list does not say who issued it' }

    let unchecked = 'it names no CRL that the wallet can load'
    const urls = new Set(certificate.crlDistributionPoints.filter((url) => /^https?:/i.test(url)))
    for (const url of urls) {
      if (limits.crls-- <= 0) return { unchecked: `the wallet looks at no more than ${MAX_CRLS} CRLs` }
      try {
        const crl = await load(url, limits)
        if (!crl) {
          unchecked = `the CRL could not be loaded from ${url}`
          continue
        }
        const result = await checkRevocation({ certificate, crl, crlIssuerCertificate: issuer, verifier })
        if (result.status === 'revoked') {
          const reason = result.reason ? ` (${result.reason})` : ''
          return { revoked: `was revoked on ${result.revocationDate.toISOString().slice(0, 10)}${reason}` }
        }
        // Without it an old CRL could be used forever
        if (result.status === 'good' && crl.nextUpdate) return {}
        unchecked = result.status === 'unknown' ? result.message : 'the CRL does not say until when it is valid'
      } catch (error) {
        unchecked = `the CRL could not be read: ${error instanceof Error ? error.message : error}`
      }
    }
    return { unchecked }
  }

  return async (path: ChainLink[], maxBytes = MAX_BYTES): Promise<Revocation> => {
    const signal = AbortSignal.timeout(TIMEOUT_MS)
    const limits: Limits = { signal, requests: MAX_REQUESTS, crls: MAX_CRLS, maxBytes }
    let unchecked: string | undefined
    // One after the other from the trust anchor down, so that the limits are used for the authorities first
    for (const [index, link] of [...path.entries()].reverse()) {
      const { subject } = link.certificate
      const whose = index === 0 ? '' : ` of the authority '${subject.commonName ?? subject.rfc4514}'`
      const result = await checkLink(link, limits)
      if (result.revoked) return { revoked: `${index === 0 ? 'Its' : 'The'} certificate${whose} ${result.revoked}` }
      if (result.unchecked) {
        unchecked = `Whether ${index === 0 ? 'its' : 'the'} certificate${whose} was revoked could not be checked: ${result.unchecked}`
      }
    }
    return { unchecked }
  }
}
