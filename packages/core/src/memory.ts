import type { Jwk } from '@owf/jose'
import type { KeyStore, PendingRequest, StoredCredential, WalletStorage } from './types.ts'
import { generateEs256KeyPair, signEs256 } from './webcrypto.ts'

/** In-memory storage and keys, for tests. */
export function createMemoryStores(): { storage: WalletStorage; keys: KeyStore; keyCount: () => number } {
  const credentials = new Map<string, StoredCredential>()
  const requests = new Map<string, PendingRequest>()
  const privateJwks = new Map<string, Jwk>()

  return {
    keyCount: () => privateJwks.size,
    keys: {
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
    },
    storage: {
      listCredentials: async () => structuredClone([...credentials.values()]),
      saveCredential: async (credential) => void credentials.set(credential.id, structuredClone(credential)),
      deleteCredential: async (id) => void credentials.delete(id),
      saveRequest: async (request) => void requests.set(request.id, structuredClone(request)),
      async takeRequest(id) {
        const request = requests.get(id)
        requests.delete(id)
        return request
      },
    },
  }
}
