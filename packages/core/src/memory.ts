import type { Jwk } from '@owf/jose'
import { createSigner } from './signer.ts'
import type { TrustListCache, TrustListState } from './trust-lists.ts'
import type {
  DeferredCredential,
  HistoryEntry,
  KeyStore,
  PendingRequest,
  Signer,
  StoredCredential,
  WalletStorage,
} from './types.ts'
import { generateEs256KeyPair, signEs256, webCrypto } from './webcrypto.ts'

export function createMemoryTrustListCache(): TrustListCache {
  const states = new Map<string, TrustListState>()
  return {
    get: async (url) => structuredClone(states.get(url)),
    put: async (state) => void states.set(state.url, structuredClone(state)),
  }
}

/** In-memory storage and keys, for tests. The signer doesn't ask for a confirmation. */
export function createMemoryStores({ allowMistakes }: { allowMistakes?: boolean } = {}): {
  storage: WalletStorage
  keys: KeyStore
  signer: Signer
  keyCount: () => number
} {
  const credentials = new Map<string, StoredCredential>()
  const deferred = new Map<string, DeferredCredential>()
  const leases = new Map<string, number>()
  const requests = new Map<string, PendingRequest>()
  const history = new Map<string, HistoryEntry>()
  const privateJwks = new Map<string, Jwk>()

  const keys: KeyStore = {
    async create() {
      const { publicJwk, privateJwk } = await generateEs256KeyPair()
      const keyId = crypto.randomUUID()
      privateJwks.set(keyId, privateJwk)
      return { keyId, publicJwk }
    },
    async sign(keyId, data) {
      const privateJwk = privateJwks.get(keyId)
      if (!privateJwk) throw new Error('Unknown key')
      return signEs256(privateJwk, data)
    },
    async delete(keyId) {
      privateJwks.delete(keyId)
    },
  }

  return {
    keyCount: () => privateJwks.size,
    keys,
    signer: createSigner({ keys, crypto: webCrypto, verifyConfirmation: async () => {}, allowMistakes }),
    storage: {
      listCredentials: async () => structuredClone([...credentials.values()]),
      saveCredential: async (credential) => void credentials.set(credential.id, structuredClone(credential)),
      async updateCredential(id, change) {
        const current = credentials.get(id)
        if (!current) return undefined
        const changed = change(structuredClone(current))
        credentials.set(id, structuredClone(changed))
        return changed
      },
      deleteCredential: async (id) => void credentials.delete(id),
      listDeferred: async () => structuredClone([...deferred.values()]),
      saveDeferred: async (credential) => void deferred.set(credential.id, structuredClone(credential)),
      async claimDeferred(id, nextCheckAt) {
        const credential = deferred.get(id)
        if (!credential || credential.nextCheckAt > Date.now()) return undefined
        deferred.set(id, { ...credential, nextCheckAt })
        return structuredClone(credential)
      },
      deleteDeferred: async (id) => void deferred.delete(id),
      async acquireLease(name, expiresAt) {
        if ((leases.get(name) ?? 0) > Date.now()) return false
        leases.set(name, expiresAt)
        return true
      },
      async releaseLease(name, expiresAt) {
        if (leases.get(name) === expiresAt) leases.delete(name)
      },
      saveRequest: async (request) => void requests.set(request.id, structuredClone(request)),
      async takeRequest(id) {
        const request = requests.get(id)
        requests.delete(id)
        return request
      },
      getRequest: async (id) => structuredClone(requests.get(id)),
      listHistory: async () => structuredClone([...history.values()].sort((a, b) => b.createdAt - a.createdAt)),
      saveHistoryEntry: async (entry) => void history.set(entry.id, structuredClone(entry)),
      deleteHistoryEntry: async (id) => void history.delete(id),
      async markHistorySeen(ids) {
        for (const id of ids) delete history.get(id)?.unseen
      },
    },
  }
}
