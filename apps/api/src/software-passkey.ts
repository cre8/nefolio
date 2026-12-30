import type {
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/server'

const base64Url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url')
const sha256 = async (data: string | Uint8Array<ArrayBuffer>) =>
  new Uint8Array(
    await crypto.subtle.digest('SHA-256', typeof data === 'string' ? new TextEncoder().encode(data) : data)
  )

/** A passkey for tests, which does what a browser and an authenticator would do. */
export async function createSoftwarePasskey(id: string) {
  const { publicKey, privateKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ])
  const point = Buffer.from(await crypto.subtle.exportKey('raw', publicKey))
  // A COSE key: kty EC2, alg ES256, crv P-256, x and y
  const cose = Buffer.concat([
    Buffer.from('a5010203262001215820', 'hex'),
    point.subarray(1, 33),
    Buffer.from('225820', 'hex'),
    point.subarray(33),
  ])
  let counter = 0

  return {
    id: base64Url(Buffer.from(id)),
    publicKey: cose.toString('base64'),

    async register(options: PublicKeyCredentialCreationOptionsJSON, { origin }: { origin: string }) {
      const credentialId = Buffer.from(id)
      const authenticatorData = Buffer.concat([
        await sha256(options.rp.id ?? ''),
        // User present and verified, and a key is included. Then the counter, an empty AAGUID and the key
        Buffer.from([0b1000101]),
        Buffer.alloc(4 + 16),
        Buffer.from([0, credentialId.length]),
        credentialId,
        cose,
      ])
      // CBOR: { fmt: 'none', attStmt: {}, authData }
      const attestation = Buffer.concat([
        Buffer.from('a363666d74646e6f6e656761747453746d74a068617574684461746158', 'hex'),
        Buffer.from([authenticatorData.length]),
        authenticatorData,
      ])
      const clientDataJSON = JSON.stringify({ type: 'webauthn.create', challenge: options.challenge, origin })
      return {
        id: this.id,
        rawId: this.id,
        type: 'public-key' as const,
        clientExtensionResults: {},
        response: {
          clientDataJSON: base64Url(Buffer.from(clientDataJSON)),
          attestationObject: base64Url(attestation),
        },
      }
    },

    async confirm(
      options: PublicKeyCredentialRequestOptionsJSON,
      { origin = 'https://wallet.example', userVerified = true } = {}
    ) {
      const clientDataJSON = JSON.stringify({ type: 'webauthn.get', challenge: options.challenge, origin })
      const count = Buffer.alloc(4)
      count.writeUInt32BE(++counter)
      const authenticatorData = Buffer.concat([
        await sha256(options.rpId ?? ''),
        Buffer.from([userVerified ? 0b101 : 0b001]),
        count,
      ])
      const signed = Buffer.concat([authenticatorData, await sha256(clientDataJSON)])
      const signature = Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, signed))
      return {
        id: this.id,
        rawId: this.id,
        type: 'public-key',
        response: {
          clientDataJSON: base64Url(Buffer.from(clientDataJSON)),
          authenticatorData: base64Url(authenticatorData),
          signature: base64Url(toDer(signature)),
        },
      }
    },
  }
}

/** WebAuthn has ECDSA signatures in DER, WebCrypto as two numbers of 32 bytes. */
function toDer(signature: Buffer) {
  const integers = [signature.subarray(0, 32), signature.subarray(32)].map((bytes) => {
    let start = 0
    while (start < 31 && bytes[start] === 0) start++
    const number = bytes.subarray(start)
    const value = (number[0] ?? 0) >= 0x80 ? Buffer.concat([Buffer.from([0]), number]) : number
    return Buffer.concat([Buffer.from([2, value.length]), value])
  })
  const body = Buffer.concat(integers)
  return Buffer.concat([Buffer.from([0x30, body.length]), body])
}
