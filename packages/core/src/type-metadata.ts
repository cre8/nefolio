import { getGlobalConfig } from '@openid4vc/oauth2'
import type { WalletFetch } from './callbacks.ts'
import { readClaimEntries, readDisplayEntries } from './display.ts'
import { WalletError } from './error.ts'
import { checkIntegrity } from './integrity.ts'
import { limitedFetch } from './limited-fetch.ts'
import { TRANSACTION_TYPES } from './transaction.ts'
import type { ClaimLabel, CredentialDisplay, LocalizedText, TransactionType, WalletCrypto } from './types.ts'

/**
 * The type metadata that the `vct` of an SD-JWT VC refers to: how credentials of the type look, what their claims are
 * called, and which transactions they can confirm (TS12). It is loaded when a credential is received or renewed, and kept
 * with it. It must not be loaded for a request, as whoever publishes it would learn when the credential is used.
 *
 * @see https://www.ietf.org/archive/id/draft-ietf-oauth-sd-jwt-vc-28.html#section-5
 */
export interface TypeMetadata {
  display: CredentialDisplay[]
  claimLabels: ClaimLabel[]
  transactionTypes: TransactionType[]
}

type Json = Record<string, unknown>
interface Options {
  fetch: WalletFetch
  crypto: WalletCrypto
}

const MAX_BYTES = 1024 * 1024
/** Of a type and those that it extends. */
const MAX_DOCUMENTS = 5

/** As in TS12, but for the names of claims, which have no limit there. */
const MAX_LENGTH = { claim: 50, transaction_title: 50, security_hint: 250 }

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

function isLoadable(url: unknown): url is string {
  if (typeof url !== 'string' || !URL.canParse(url)) return false
  const { protocol } = new URL(url)
  return protocol === 'https:' || (protocol === 'http:' && getGlobalConfig().allowInsecureUrls === true)
}

/**
 * Reads the metadata for a credential with these claims. Without any, or when it can't be loaded, that is `undefined`: the
 * credential works without it. But the credential is refused when a document is not the one that the issuer signed the
 * hash of, or extends itself, as the draft requires.
 */
export async function loadTypeMetadata(claims: Json, options: Options): Promise<TypeMetadata | undefined> {
  if (!isLoadable(claims.vct)) return undefined
  try {
    const chain = await loadChain(claims.vct, claims['vct#integrity'], options)
    // A type replaces the `display` of the one that it extends as a whole, but only adds to its claims
    const display = chain.find(({ display }) => display !== undefined)?.display
    return {
      display: readDisplayEntries(display).filter(({ name }) => name !== ''),
      claimLabels: readClaimEntries(mergeClaims(chain)),
      transactionTypes: await readTransactionTypes(chain, claims, options),
    }
  } catch (error) {
    if (error instanceof WalletError) throw error
    console.warn(`Could not load the type metadata of ${claims.vct}: ${messageOf(error)}`)
    return undefined
  }
}

/** The metadata of the type, followed by that of the types it extends. All of them are needed (Section 5.4). */
async function loadChain(vct: string, integrity: unknown, options: Options): Promise<Json[]> {
  const chain: Json[] = []
  let next: { vct: unknown; integrity: unknown } | undefined = { vct, integrity }
  while (next) {
    const { vct, integrity } = next
    if (chain.some((metadata) => metadata.vct === vct)) {
      throw new WalletError('issuer_error', `The type of the credential extends itself: ${vct}`)
    }
    if (chain.length === MAX_DOCUMENTS) throw new Error(`It extends more than ${MAX_DOCUMENTS - 1} others`)
    const metadata = await loadJson(vct, [integrity], options)
    if (!isObject(metadata) || metadata.vct !== vct) throw new Error(`${vct} is for another type`)
    chain.push(metadata)
    next =
      metadata.extends === undefined ? undefined : { vct: metadata.extends, integrity: metadata['extends#integrity'] }
  }
  return chain
}

/** `integrities` are the hashes that it must have. Those that are `undefined` don't exist. */
async function loadJson(url: unknown, integrities: unknown[], { fetch, crypto }: Options): Promise<unknown> {
  if (!isLoadable(url)) throw new Error(`${url} is not an https URL`)
  let bytes: Uint8Array
  try {
    const response = await limitedFetch(fetch, url, { headers: { Accept: 'application/json' } }, MAX_BYTES)
    if (!response.ok) throw new Error(`status ${response.status}`)
    bytes = new Uint8Array(await response.arrayBuffer())
  } catch (error) {
    // Never a `WalletError`, which would refuse the credential
    throw new Error(`${url}: ${messageOf(error)}`)
  }
  for (const integrity of integrities) {
    if (integrity !== undefined && !(await checkIntegrity(bytes, integrity, crypto))) {
      throw new WalletError('issuer_error', `The content of ${url} is not what the issuer signed the hash of`)
    }
  }
  return JSON.parse(new TextDecoder().decode(bytes))
}

/** What a type says about a claim is added to what the types say that it extends (Section 5.6.5). */
function mergeClaims(chain: Json[]): Json[] {
  const merged = new Map<string, Json>()
  for (const { claims } of [...chain].reverse()) {
    for (const claim of Array.isArray(claims) ? claims.filter(isObject) : []) {
      const key = JSON.stringify(claim.path)
      merged.set(key, { ...merged.get(key), ...claim })
    }
  }
  return [...merged.values()]
}

/** Only of the types that the wallet knows, as it refuses all others. */
async function readTransactionTypes(chain: Json[], claims: Json, options: Options): Promise<TransactionType[]> {
  const types = chain.find((metadata) => isObject(metadata.transaction_data_types))?.transaction_data_types as
    | Record<string, unknown>
    | undefined
  const found: TransactionType[] = []
  for (const type of TRANSACTION_TYPES) {
    const metadata = types && Object.hasOwn(types, type) ? types[type] : undefined
    if (!isObject(metadata)) continue

    /** What is in the metadata itself, or in another document. The credential can have the hash of that. */
    const read = async (name: 'claims' | 'ui_labels') => {
      const uri = `${name}_uri`
      if (metadata[uri] === undefined) return metadata[name]
      const signed = isObject(claims.transaction_data_types) ? claims.transaction_data_types[type] : undefined
      const integrity = `${uri}#integrity`
      try {
        const hashes = [metadata[integrity], isObject(signed) ? signed[integrity] : undefined]
        return await loadJson(metadata[uri], hashes, options)
      } catch (error) {
        if (error instanceof WalletError) throw error
        console.warn(`Could not load the labels of a transaction: ${messageOf(error)}`)
        return undefined
      }
    }

    const labels = await read('ui_labels')
    const describedClaims = await read('claims')
    const { transaction_title: title, security_hint: hint } = isObject(labels) ? labels : {}
    found.push({
      type,
      title: readTexts(title, 'value', MAX_LENGTH.transaction_title),
      hint: readTexts(hint, 'value', MAX_LENGTH.security_hint),
      claimLabels: (Array.isArray(describedClaims) ? describedClaims.filter(isObject) : []).flatMap(
        ({ path, display }) => {
          const names = readTexts(display, 'label', MAX_LENGTH.claim)
          return Array.isArray(path) && path.length > 0 && names.length > 0 ? [{ path, names }] : []
        }
      ),
    })
  }
  return found
}

/**
 * Texts that are shown next to what the user confirms. So they are short, and without characters that move or hide the text
 * around them, such as a right-to-left override.
 */
function readTexts(value: unknown, member: 'value' | 'label', maxLength: number): LocalizedText[] {
  return (Array.isArray(value) ? value.filter(isObject) : []).flatMap((entry) => {
    const raw = entry[member]
    if (typeof raw !== 'string') return []
    const characters = [
      ...raw
        .replaceAll(/\p{Cf}/gu, '')
        .replaceAll(/[\p{C}\s]+/gu, ' ')
        .trim(),
    ]
    const name = characters.length > maxLength ? `${characters.slice(0, maxLength - 1).join('')}…` : characters.join('')
    const locale = entry.lang ?? entry.locale
    return name ? [{ locale: typeof locale === 'string' ? locale : undefined, name }] : []
  })
}
