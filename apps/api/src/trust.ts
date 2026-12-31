import { parseTrustSource, TrustLists, type WalletOptions } from '@wallet/core'
import { webCrypto } from '@wallet/core/webcrypto'
import { createListCache } from './list-cache.ts'
import type { Database } from './schema.ts'

/** The lists that the European Commission publishes for testing. */
const EC_ACCEPTANCE_LISTS = ['pid', 'pub-eaa', 'wrpac', 'wrprc'].map(
  (name) => `https://acceptance.trust.tech.ec.europa.eu/lists/eudiw/${name}-providers.json`
)

/**
 * Reads the setting `TRUST_LISTS`: URLs with spaces between them, or `none`. With a role in front, as in
 * `access=https://ca.example/root.pem`, it is the certificate of an authority instead of a list. With
 * `#sha256=<fingerprint>` at the end, only a list that this certificate signed is used.
 */
export function parseTrustLists(setting: string | undefined): string[] {
  const urls = setting?.split(/\s+/).filter(Boolean) ?? []
  if (urls.length === 0) return EC_ACCEPTANCE_LISTS
  if (urls.join() === 'none') return []
  const invalid = urls.find((source) => !URL.canParse(parseTrustSource(source).url))
  if (invalid) throw new Error(`TRUST_LISTS has something that is not a URL: ${invalid}`)
  return urls
}

export function createTrust(options: { db: Database; urls: string[]; fetch: WalletOptions['fetch'] }): TrustLists {
  const { db, urls, fetch } = options
  return new TrustLists({
    urls,
    fetch,
    crypto: webCrypto,
    cache: createListCache(db),
  })
}
