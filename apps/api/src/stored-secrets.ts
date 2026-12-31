import type { EncryptedValue, KeyVault } from './key-vault.ts'

/** What gives access to an issuer or a browser, as paths in the JSON of a row. A new field that does has to be added here. */
const SECRETS = {
  credential: [['refresh', 'token']],
  deferred_credential: [['accessToken'], ['refreshToken']],
  // The grants of an offer have the pre-authorized code and the state at the issuer
  pending_request: [['offer', 'grants'], ['pkceCodeVerifier']],
  // Whoever has the address can try to send to the browser
  push_subscription: [['endpoint'], ['keys']],
}

type Json = Record<string, unknown>
/** The secrets by their path, in one value. */
type Sealed = { sealed?: EncryptedValue }

/** The object that has the last part of a path, if there is one. */
const parentOf = (data: object, path: string[]) =>
  path.slice(0, -1).reduce<Json | undefined>((value, name) => value?.[name] as Json | undefined, data as Json)

const lastOf = (path: string[]) => path[path.length - 1] as string

/** Encrypts the secrets in the JSON of one table for one user, so that the rest of it can still be read without them. */
export function createStoredSecrets(vault: KeyVault, table: keyof typeof SECRETS, userId: string) {
  const paths = SECRETS[table]
  const placeOf = (id: string) => [table, userId, id]

  return {
    /** What to store. Without a secret of the server, that is `data` as it is. */
    async seal<T extends object>(id: string, data: T): Promise<T> {
      const isSecret = (path: string[]) => parentOf(data, path)?.[lastOf(path)] !== undefined
      if (!paths.some(isSecret)) return data
      const rest = structuredClone(data)
      const secrets: Json = {}
      for (const path of paths.filter(isSecret)) {
        const parent = parentOf(rest, path) as Json
        secrets[path.join('.')] = parent[lastOf(path)]
        delete parent[lastOf(path)]
      }
      const sealed = await vault.seal(secrets, placeOf(id))
      return sealed ? { ...rest, sealed } : data
    },

    /**
     * What `seal` got. `complete` is false when the secrets of this row can't be decrypted, which are then left out. It
     * throws when none can be, as the server has no or the wrong secret.
     */
    async open<T extends object>(id: string, stored: T): Promise<{ data: T; complete: boolean }> {
      const { sealed, ...rest } = stored as T & Sealed
      if (!sealed) return { data: stored, complete: true }
      const data = rest as unknown as T
      const secrets = await vault.open<Json>(sealed, placeOf(id))
      for (const path of secrets ? paths : []) {
        const value = secrets?.[path.join('.')]
        const parent = parentOf(data, path)
        if (value !== undefined && parent) parent[lastOf(path)] = value
      }
      return { data, complete: secrets !== undefined }
    },

    /** The same row encrypted, when it is from before the server had a secret. */
    async upgrade<T extends object>(id: string, stored: T): Promise<T | undefined> {
      if (!vault.encrypts || (stored as Sealed).sealed) return undefined
      const data = await this.seal(id, stored)
      return data === stored ? undefined : data
    },
  }
}
