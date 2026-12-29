import { Hono } from 'hono'
import {
  base64url,
  type CryptoKey,
  calculateJwkThumbprint,
  compactDecrypt,
  exportJWK,
  generateKeyPair,
  importJWK,
  type JWK,
  jwtVerify,
  SignJWT,
} from 'jose'
import { dnsName, selfSignedCertificate } from './certificate.ts'
import { createMdocIssuer, MDOC_NAMESPACE, MDOC_PID, verifyDeviceResponse } from './mdoc.ts'

/**
 * A minimal issuer and verifier to test the wallet against. It is written with `jose` and `cbor2`, on purpose:
 * with the libraries of the wallet on both sides, a mistake in one of them would not show.
 */

const PRE_AUTHORIZED_CODE_GRANT = 'urn:ietf:params:oauth:grant-type:pre-authorized_code'
export type ConfigurationId = 'pid' | 'pid-mdoc'
const VCT = 'urn:eudi:pid:1'

const PID_CLAIMS = {
  given_name: 'Erika',
  family_name: 'Mustermann',
  birthdate: '1984-08-12',
  nationalities: ['DE'],
}

const encode = (value: unknown) => base64url.encode(JSON.stringify(value))
const randomId = () => base64url.encode(crypto.getRandomValues(new Uint8Array(24)))
const sha256 = async (value: string) =>
  base64url.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))))

export interface PresentationRequestOptions {
  dcqlQuery?: unknown
  responseMode?: 'direct_post' | 'direct_post.jwt'
  extraParams?: Record<string, unknown>
  /** Send a signed request object by reference, from a verifier identified by its certificate (`x509_san_dns`). */
  signed?: boolean
}

export type PresentationOutcome =
  | { status: 'pending' }
  | { status: 'declined'; error: string }
  | { status: 'invalid'; error: string }
  | { status: 'verified'; claims: Record<string, unknown>; encrypted: boolean; holderKey: string }

export const DEFAULT_DCQL_QUERY = {
  credentials: [
    {
      id: 'pid',
      format: 'dc+sd-jwt',
      meta: { vct_values: [VCT] },
      claims: [{ path: ['given_name'] }, { path: ['birthdate'] }],
    },
  ],
}

export const MDOC_DCQL_QUERY = {
  credentials: [
    {
      id: 'pid-mdoc',
      format: 'mso_mdoc',
      meta: { doctype_value: MDOC_PID },
      claims: [{ path: [MDOC_NAMESPACE, 'given_name'] }, { path: [MDOC_NAMESPACE, 'birth_date'] }],
    },
  ],
}

export async function createTestParties({ baseUrl, batchSize = 3 }: { baseUrl: string; batchSize?: number }) {
  const issuerUrl = `${baseUrl}/issuer`
  const issuerKey = await keyPair('issuer-key')
  const encryptionKey = await keyPair('encryption-key', 'ECDH-ES')

  const verifierKey = await keyPair('verifier-key')
  const verifierCertificate = await selfSignedCertificate(verifierKey, 'CN=Test Verifier', [
    dnsName(new URL(baseUrl).hostname),
  ])
  const mdocIssuer = await createMdocIssuer()
  const requestObjects = new Map<string, Record<string, unknown>>()

  const codes = new Map<string, { txCode?: string; configurationId: ConfigurationId }>()
  const accessTokens = new Map<string, { jkt: string; configurationId: ConfigurationId }>()
  const nonces = new Set<string>()
  const sessions = new Map<
    string,
    { nonce: string; clientId: string; responseUri: string; encrypted: boolean; outcome: PresentationOutcome }
  >()

  /** What a test can change to see how the wallet handles a wrong issuer. */
  const faults = { bindToWrongKey: false, invalidSignature: false, invalidRequestSignature: false }

  async function issue(holderJwk: JWK) {
    const disclosures = Object.entries(PID_CLAIMS).map((claim) => encode([randomId(), ...claim]))
    const jwt = await new SignJWT({
      iss: issuerUrl,
      vct: VCT,
      cnf: { jwk: faults.bindToWrongKey ? issuerKey.publicJwk : holderJwk },
      _sd: await Promise.all(disclosures.map(sha256)),
      _sd_alg: 'sha-256',
    })
      .setProtectedHeader({ alg: 'ES256', typ: 'dc+sd-jwt', kid: 'issuer-key' })
      .setIssuedAt()
      .setExpirationTime('30d')
      .sign(faults.invalidSignature ? wrongKey : issuerKey.privateKey)
    return [jwt, ...disclosures, ''].join('~')
  }
  const wrongKey = (await generateKeyPair('ES256')).privateKey

  async function verifyPresentation(presentation: string, session: { nonce: string; clientId: string }) {
    const parts = presentation.split('~')
    const [jwt = ''] = parts
    const keyBindingJwt = parts.at(-1) ?? ''
    const { payload } = await jwtVerify(jwt, issuerKey.publicKey, { typ: 'dc+sd-jwt' })
    const { jwk } = payload.cnf as { jwk: JWK }

    const keyBinding = await jwtVerify(keyBindingJwt, await importJWK(jwk, 'ES256'), {
      typ: 'kb+jwt',
      audience: session.clientId,
      maxTokenAge: '1m',
    })
    if (keyBinding.payload.nonce !== session.nonce) throw new Error('Wrong nonce')
    if (keyBinding.payload.sd_hash !== (await sha256(presentation.slice(0, presentation.lastIndexOf('~') + 1)))) {
      throw new Error('Wrong sd_hash')
    }

    const claims: Record<string, unknown> = {}
    for (const disclosure of parts.slice(1, -1)) {
      if (!(payload._sd as string[]).includes(await sha256(disclosure))) throw new Error('Unknown disclosure')
      const [, name, value] = JSON.parse(new TextDecoder().decode(base64url.decode(disclosure)))
      claims[name] = value
    }
    return { claims, holderKey: await calculateJwkThumbprint(jwk) }
  }

  const app = new Hono()
    // The well-known path goes between the host and the path of the issuer
    .get('/.well-known/openid-credential-issuer/issuer', (c) =>
      c.json({
        credential_issuer: issuerUrl,
        credential_endpoint: `${issuerUrl}/credential`,
        nonce_endpoint: `${issuerUrl}/nonce`,
        display: [{ name: 'Test PID Issuer', locale: 'en' }],
        ...(batchSize > 1 ? { batch_credential_issuance: { batch_size: batchSize } } : {}),
        credential_configurations_supported: {
          pid: {
            format: 'dc+sd-jwt',
            vct: VCT,
            cryptographic_binding_methods_supported: ['jwk'],
            credential_signing_alg_values_supported: ['ES256'],
            proof_types_supported: { jwt: { proof_signing_alg_values_supported: ['ES256'] } },
            credential_metadata: { display: [{ name: 'Test PID', locale: 'en' }] },
          },
          'pid-mdoc': {
            format: 'mso_mdoc',
            doctype: MDOC_PID,
            cryptographic_binding_methods_supported: ['cose_key'],
            credential_signing_alg_values_supported: [-7],
            proof_types_supported: { jwt: { proof_signing_alg_values_supported: ['ES256'] } },
            credential_metadata: { display: [{ name: 'Test PID (mdoc)', locale: 'en' }] },
          },
        },
      })
    )
    .get('/.well-known/oauth-authorization-server/issuer', (c) =>
      c.json({
        issuer: issuerUrl,
        token_endpoint: `${issuerUrl}/token`,
        response_types_supported: ['code'],
        grant_types_supported: [PRE_AUTHORIZED_CODE_GRANT],
        dpop_signing_alg_values_supported: ['ES256'],
      })
    )
    .get('/.well-known/jwt-vc-issuer/issuer', (c) =>
      c.json({ issuer: issuerUrl, jwks: { keys: [issuerKey.publicJwk] } })
    )
    .post('/issuer/token', async (c) => {
      const form = await c.req.parseBody()
      const code = String(form['pre-authorized_code'])
      const grant = codes.get(code)
      if (form.grant_type !== PRE_AUTHORIZED_CODE_GRANT || !grant || grant.txCode !== form.tx_code) {
        return c.json({ error: 'invalid_grant' }, 400)
      }
      const jkt = await verifyDpop(c.req.header('DPoP'), 'POST', `${issuerUrl}/token`)
      codes.delete(code)
      const accessToken = randomId()
      accessTokens.set(accessToken, { jkt, configurationId: grant.configurationId })
      return c.json({ access_token: accessToken, token_type: 'DPoP', expires_in: 300 })
    })
    .post('/issuer/nonce', (c) => {
      const nonce = randomId()
      nonces.add(nonce)
      return c.json({ c_nonce: nonce }, 200, { 'Cache-Control': 'no-store' })
    })
    .post('/issuer/credential', async (c) => {
      const accessToken = c.req.header('Authorization')?.replace(/^DPoP /, '') ?? ''
      const jkt = await verifyDpop(c.req.header('DPoP'), 'POST', `${issuerUrl}/credential`, accessToken)
      const token = accessTokens.get(accessToken)
      if (token?.jkt !== jkt) return c.json({ error: 'invalid_token' }, 401)

      const request = await c.req.json<{ credential_configuration_id?: string; proofs?: { jwt?: string[] } }>()
      const proofs = request.proofs?.jwt ?? []
      if (
        request.credential_configuration_id !== token.configurationId ||
        !proofs.length ||
        proofs.length > batchSize
      ) {
        return c.json({ error: 'invalid_credential_request' }, 400)
      }

      const usedNonces = new Set<string>()
      const credentials = []
      for (const proof of proofs) {
        const { payload, key } = await verifyWithEmbeddedJwk(proof, 'openid4vci-proof+jwt', { audience: issuerUrl })
        if (!nonces.has(String(payload.nonce))) return c.json({ error: 'invalid_nonce' }, 400)
        usedNonces.add(String(payload.nonce))
        credentials.push({
          credential:
            token.configurationId === 'pid-mdoc'
              ? await mdocIssuer.issue(faults.bindToWrongKey ? issuerKey.publicJwk : key, faults)
              : await issue(key),
        })
      }
      for (const nonce of usedNonces) nonces.delete(nonce)
      return c.json({ credentials })
    })
    .get('/verifier/request/:id', async (c) => {
      const params = requestObjects.get(c.req.param('id'))
      if (!params) return c.notFound()
      requestObjects.delete(c.req.param('id'))
      const jwt = await new SignJWT({ ...params, aud: 'https://self-issued.me/v2' })
        .setProtectedHeader({ alg: 'ES256', typ: 'oauth-authz-req+jwt', x5c: [verifierCertificate] })
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(faults.invalidRequestSignature ? wrongKey : verifierKey.privateKey)
      return c.body(jwt, 200, { 'Content-Type': 'application/oauth-authz-req+jwt' })
    })
    .post('/verifier/response/:id', async (c) => {
      const session = sessions.get(c.req.param('id'))
      if (session?.outcome.status !== 'pending') return c.json({ error: 'invalid_request' }, 400)

      let response = (await c.req.parseBody()) as Record<string, unknown>
      try {
        const encrypted = typeof response.response === 'string'
        if (typeof response.error === 'string') {
          session.outcome = { status: 'declined', error: response.error }
          return c.json({})
        }
        if (encrypted !== session.encrypted) throw new Error('The response has the wrong response mode')
        if (encrypted) {
          const { plaintext } = await compactDecrypt(String(response.response), encryptionKey.privateKey)
          response = JSON.parse(new TextDecoder().decode(plaintext))
        }
        if (response.state !== c.req.param('id')) throw new Error('Wrong state')

        const vpToken = typeof response.vp_token === 'string' ? JSON.parse(response.vp_token) : response.vp_token
        const results = await Promise.all(
          (Object.values(vpToken) as string[][]).flat().map((presentation) =>
            // An SD-JWT always has a tilde, and base64url never has
            presentation.includes('~')
              ? verifyPresentation(presentation, session)
              : verifyDeviceResponse(presentation, {
                  ...session,
                  issuerCertificate: mdocIssuer.certificate,
                  issuerKey: mdocIssuer.publicKey,
                  encryptionJwk: session.encrypted ? encryptionKey.publicJwk : undefined,
                })
          )
        )
        const [first] = results
        if (!first) throw new Error('No presentation')
        session.outcome = { status: 'verified', encrypted, ...first }
        return c.json({ redirect_uri: `${baseUrl}/verifier/result/${c.req.param('id')}` })
      } catch (error) {
        session.outcome = { status: 'invalid', error: error instanceof Error ? error.message : String(error) }
        return c.json({ error: 'invalid_request' }, 400)
      }
    })
    .get('/verifier/result/:id', (c) => c.json(outcome(c.req.param('id'))))

  const outcome = (id: string): PresentationOutcome => sessions.get(id)?.outcome ?? { status: 'pending' }

  function createOffer(options: { txCode?: string; configurationId?: ConfigurationId } = {}): string {
    const { txCode, configurationId = 'pid' } = options
    const code = randomId()
    codes.set(code, { txCode, configurationId })
    const offer = {
      credential_issuer: issuerUrl,
      credential_configuration_ids: [configurationId],
      grants: {
        [PRE_AUTHORIZED_CODE_GRANT]: {
          'pre-authorized_code': code,
          ...(txCode ? { tx_code: { input_mode: 'numeric', length: txCode.length } } : {}),
        },
      },
    }
    return `openid-credential-offer://?credential_offer=${encodeURIComponent(JSON.stringify(offer))}`
  }

  function createPresentationRequest(options: PresentationRequestOptions = {}): { id: string; url: string } {
    const { dcqlQuery = DEFAULT_DCQL_QUERY, responseMode = 'direct_post.jwt', extraParams = {}, signed } = options
    const id = randomId()
    const nonce = randomId()
    const responseUri = `${baseUrl}/verifier/response/${id}`
    const clientId = signed ? `x509_san_dns:${new URL(baseUrl).hostname}` : `redirect_uri:${responseUri}`
    sessions.set(id, {
      nonce,
      clientId,
      responseUri,
      encrypted: responseMode === 'direct_post.jwt',
      outcome: { status: 'pending' },
    })

    const params = {
      client_id: clientId,
      response_type: 'vp_token',
      response_mode: responseMode,
      response_uri: responseUri,
      nonce,
      state: id,
      dcql_query: dcqlQuery,
      client_metadata: {
        client_name: 'Test Verifier',
        vp_formats_supported: {
          'dc+sd-jwt': { 'sd-jwt_alg_values': ['ES256'], 'kb-jwt_alg_values': ['ES256'] },
          mso_mdoc: { issuerauth_alg_values: [-7], deviceauth_alg_values: [-7] },
        },
        jwks: { keys: [{ ...encryptionKey.publicJwk, use: 'enc', alg: 'ECDH-ES' }] },
        encrypted_response_enc_values_supported: ['A256GCM'],
      },
      ...extraParams,
    }
    if (signed) {
      requestObjects.set(id, params)
      const query = new URLSearchParams({ client_id: clientId, request_uri: `${baseUrl}/verifier/request/${id}` })
      return { id, url: `openid4vp://?${query}` }
    }
    const query = new URLSearchParams(
      Object.entries(params).map(([name, value]) => [name, typeof value === 'string' ? value : JSON.stringify(value)])
    )
    return { id, url: `openid4vp://?${query}` }
  }

  return { app, createOffer, createPresentationRequest, outcome, faults }
}

async function keyPair(kid: string, alg = 'ES256') {
  const { publicKey, privateKey } = await generateKeyPair(alg, { extractable: true })
  return { publicKey, privateKey, publicJwk: { ...(await exportJWK(publicKey)), kid } }
}

async function verifyWithEmbeddedJwk(jwt: string, typ: string, options: { audience?: string } = {}) {
  let key: JWK | undefined
  const { payload } = await jwtVerify(
    jwt,
    async (header) => {
      key = header.jwk as JWK
      return (await importJWK(key, header.alg)) as CryptoKey
    },
    { typ, maxTokenAge: '1m', ...options }
  )
  if (!key || 'd' in key) throw new Error('The JWT has no public key')
  return { payload, key }
}

async function verifyDpop(proof: string | undefined, method: string, url: string, accessToken?: string) {
  const { payload, key } = await verifyWithEmbeddedJwk(proof ?? '', 'dpop+jwt')
  if (payload.htm !== method || payload.htu !== url) throw new Error('The DPoP proof is for another request')
  if (accessToken && payload.ath !== (await sha256(accessToken))) throw new Error('Wrong ath')
  return calculateJwkThumbprint(key)
}
