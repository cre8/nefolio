import { base64, base64url, bytesToString } from '@owf/identity-common'
import { DeviceRequest, DeviceResponse, IssuerSigned } from '@owf/mdoc'
import { parseCertificate } from '@owf/x509'
import { readClaims } from './mdoc.ts'
import {
  all,
  claims,
  fields,
  HIDDEN,
  id,
  isObject,
  json,
  type LogValue,
  list,
  nameOf,
  names,
  party,
  publicText,
  queryOf,
  Redactor,
  type Rule,
  record,
  secret,
  shown,
  text,
  url,
} from './redactor.ts'

/**
 * What the protocol log shows of the messages of OpenID4VCI, OpenID4VP and OAuth, and of what is signed or encoded in them.
 * A field that is not here is hidden. Nothing that was signed is kept as a whole, so that it can't be used by someone who
 * reads the log.
 */

/** In what was decoded, says what it was. */
const TYPE = '$type'

const LOOK = {
  ...all(id, 'background_color text_color'),
  ...all(fields({ ...all(url, 'uri url'), alt_text: text, 'uri#integrity': shown }), 'logo background_image'),
}
const DISPLAY = list(
  fields({
    ...all(id, 'locale lang'),
    ...all(text, 'name description value content label'),
    ...LOOK,
    rendering: fields({ simple: fields(LOOK) }),
  })
)

const JWK = fields(all(shown, 'kty crv x y n e kid alg use'))
const JWKS = json(fields({ keys: list(JWK) }))

const certificate: Rule = (value, redactor) => {
  try {
    const { subject, issuer, notBefore, notAfter } = parseCertificate(String(value))
    return {
      [TYPE]: 'Certificate',
      subject: publicText(subject.rfc4514, redactor),
      issuer: publicText(issuer.rfc4514, redactor),
      notBefore: notBefore.toISOString(),
      notAfter: notAfter.toISOString(),
    }
  } catch {
    return '[hidden, not a certificate]'
  }
}

/** In all kinds of JWTs. */
const JWT_CLAIMS = { ...all(party, 'iss aud'), ...all(id, 'iat exp nbf') }
/** Without the index, as that identifies the credential to everyone who knows it. */
const STATUS = fields({ status_list: fields({ uri: url }) })

/** Also with the signature in it, which the wallet can check but someone who reads the log can't use. */
const jwt: Rule = (value, redactor) => {
  if (typeof value !== 'string') return names(value, redactor)
  const parts = value.split('.')
  if (parts.length === 5) return jwe(value, redactor)
  try {
    if (parts.length !== 3) throw new Error('Not a JWT')
    const header = decodeJson(parts[0])
    const typ = isObject(header)
      ? String(header.typ)
          .toLowerCase()
          .replace(/^application\//, '')
      : ''
    return {
      [TYPE]: 'JWT',
      header: HEADER(header, redactor),
      payload: (PAYLOADS[typ] ?? OTHER_PAYLOAD)(decodeJson(parts[1]), redactor),
      ...(parts[2] ? {} : { signature: 'missing' }),
    }
  } catch {
    return '[hidden, not a JWT]'
  }
}

const HEADER = fields({
  ...all(id, 'alg typ cty enc zip crit'),
  kid: shown,
  ...all(JWK, 'jwk epk'),
  x5c: list(certificate),
  key_attestation: jwt,
})

const jwe: Rule = (value, redactor) => {
  try {
    const plaintext = redactor.plaintexts.get(String(value))
    return {
      [TYPE]: 'JWE',
      header: HEADER(decodeJson(String(value).split('.')[0]), redactor),
      content: plaintext === undefined ? '[hidden, not decrypted]' : body(plaintext, undefined, redactor),
    }
  } catch {
    return '[hidden, not a JWE]'
  }
}

const decodeJson = (part = ''): unknown => JSON.parse(bytesToString(base64url.decode(part)))

/** The claims about the credential itself. Those about the user are hidden. */
const CREDENTIAL = fields(
  {
    ...JWT_CLAIMS,
    ...all(party, 'vct'),
    _sd_alg: id,
    // Whoever has the salt can find out the values with them
    _sd: (value) => (Array.isArray(value) ? `[${value.length} digests]` : HIDDEN),
    cnf: fields({ jwk: JWK, kid: shown }),
    status: STATUS,
  },
  claims
)

/** An SD-JWT, with or without a proof of its key. Also a JWT, as that is one without disclosures. */
const sdJwt: Rule = (value, redactor) => {
  const [credential = '', ...rest] = String(value).split('~')
  const keyBinding = rest.pop()
  try {
    const [header, payload] = credential.split('.')
    return {
      [TYPE]: 'SD-JWT VC',
      header: HEADER(decodeJson(header), redactor),
      payload: CREDENTIAL(decodeJson(payload), redactor),
      disclosures: list(disclosure)(rest, redactor),
      ...(keyBinding ? { keyBinding: jwt(keyBinding, redactor) } : {}),
    }
  } catch {
    return '[hidden, not an SD-JWT VC]'
  }
}

const disclosure: Rule = (value, redactor) => {
  try {
    // With a salt in front. An entry of an array has no name
    const parts = decodeJson(String(value)) as unknown[]
    const hidden = claims(parts.at(-1), redactor)
    return parts.length === 3 ? { [nameOf(parts[1], redactor)]: hidden } : { '…': hidden }
  } catch {
    return '[hidden, not a disclosure]'
  }
}

function mdoc(issuerSigned: IssuerSigned, redactor: Redactor): Record<string, LogValue> {
  const { mobileSecurityObject, certificateChain } = issuerSigned.issuerAuth
  const { docType, version, digestAlgorithm, validityInfo, deviceKeyInfo, status } = mobileSecurityObject
  return {
    [TYPE]: 'mdoc',
    docType: nameOf(docType, redactor),
    version: id(version, redactor),
    digestAlgorithm,
    namespaces: claims(readClaims(issuerSigned), redactor),
    validityInfo: {
      signed: validityInfo.signed.toISOString(),
      validFrom: validityInfo.validFrom.toISOString(),
      validUntil: validityInfo.validUntil.toISOString(),
    },
    deviceKey: JWK(deviceKeyInfo.deviceKey.jwk, redactor),
    ...(status?.statusList ? { status: STATUS({ status_list: { uri: status.statusList.uri } }, redactor) } : {}),
    certificates: certificateChain.map((bytes) => certificate(base64.encode(bytes), redactor)),
  }
}

const isSdJwt = (value: unknown) => typeof value === 'string' && /^eyJ|~/.test(value)

const credential: Rule = (value, redactor) => {
  if (typeof value !== 'string') return names(value, redactor)
  if (isSdJwt(value)) return sdJwt(value, redactor)
  try {
    return mdoc(IssuerSigned.fromEncodedForOid4Vci(value), redactor)
  } catch {
    return '[hidden, not readable as an mdoc]'
  }
}

function deviceResponse(response: DeviceResponse, redactor: Redactor): LogValue {
  return {
    [TYPE]: 'DeviceResponse',
    version: id(response.version, redactor),
    status: response.status,
    documents: (response.documents ?? []).map(({ issuerSigned }) => mdoc(issuerSigned, redactor)),
  }
}

const presentation: Rule = (value, redactor) => {
  if (typeof value !== 'string') return names(value, redactor)
  if (isSdJwt(value)) return sdJwt(value, redactor)
  try {
    return deviceResponse(DeviceResponse.fromEncodedForOid4Vp(value), redactor)
  } catch {
    return '[hidden, not readable as an mdoc]'
  }
}

/** What a website asks for with the protocol `org-iso-mdoc`. */
const deviceRequest: Rule = (value, redactor) => {
  try {
    const { version, docRequests } = DeviceRequest.decode(base64url.decode(String(value)))
    return {
      [TYPE]: 'DeviceRequest',
      version: id(version, redactor),
      documents: docRequests.map(({ itemsRequest, readerAuth }) => ({
        docType: nameOf(itemsRequest.docType, redactor),
        signed: readerAuth !== undefined,
        namespaces: Object.fromEntries(
          [...itemsRequest.namespaces].map(([namespace, elements]) => [
            nameOf(namespace, redactor),
            [...elements.keys()].map((element) => nameOf(element, redactor)),
          ])
        ),
      })),
    }
  } catch {
    return '[hidden, not readable as a DeviceRequest]'
  }
}

/** What was encrypted for a website that uses this protocol, in base64url. */
export function describeIsoMdocResponse(content: string | undefined, redactor: Redactor): LogValue {
  if (content === undefined) return { response: '[hidden, not decrypted]' }
  try {
    return { response: deviceResponse(DeviceResponse.decode(base64url.decode(content)), redactor) }
  } catch {
    return { response: '[hidden, not readable as an mdoc]' }
  }
}

const TRUSTED_AUTHORITIES = list(
  fields({ type: id, values: list((value, redactor) => (isUrl(value) ? url : shown)(value, redactor)) })
)
const isUrl = (value: unknown) => typeof value === 'string' && /^https?:/.test(value)

const DCQL = json(
  fields({
    credentials: list(
      fields({
        ...all(id, 'id format multiple require_cryptographic_holder_binding'),
        meta: fields({ doctype_value: id, vct_values: list(party), type_values: list(list(party)) }),
        // `values` is left to the rule for unknown fields: with an answer to it, they are those of the user
        claims: list(fields({ id, path: list(id), intent_to_retain: id })),
        claim_sets: list(list(id)),
        trusted_authorities: TRUSTED_AUTHORITIES,
      })
    ),
    credential_sets: list(fields({ options: list(list(id)), required: id, purpose: text })),
  })
)

const transactionData: Rule = (value, redactor) => {
  try {
    return fields({ type: id, credential_ids: list(id), transaction_data_hashes_alg: list(id) }, claims)(
      decodeJson(String(value)),
      redactor
    )
  } catch {
    return '[hidden, not readable]'
  }
}

/** Of ETSI TS 119 475. A party registers it to be read by everyone. */
const REGISTRATION = fields({
  ...JWT_CLAIMS,
  ...all(text, 'name sub_ln service'),
  ...all(id, 'sub country entitlements intended_use_id public_body certificate_policy'),
  ...all(url, 'privacy_policy info_uri registry_uri support_uri policy_id'),
  ...all(DISPLAY, 'purpose'),
  srv_description: list(DISPLAY),
  credentials: list(
    fields({
      format: id,
      meta: fields({ doctype_value: id, vct_values: list(party) }),
      ...all(list(fields({ path: list(id) })), 'claim claims'),
    })
  ),
  provides_attestations: list(
    fields({
      format: id,
      meta: fields({ doctype_value: id, vct_values: list(party) }),
      ...all(list(fields({ path: list(id) })), 'claim claims'),
    })
  ),
  status: STATUS,
})

/** The certificate is encoded once more, but some parties leave that out. */
const partyInfo: Rule = (value, redactor) => {
  if (typeof value !== 'string' || value.includes('.')) return jwt(value, redactor)
  try {
    return jwt(bytesToString(base64url.decode(value)), redactor)
  } catch {
    return '[hidden, not a JWT]'
  }
}
const PARTY_INFO = json(list(fields({ format: id, data: partyInfo, credential_ids: list(id) })))

const KEY_ATTESTATIONS_REQUIRED = fields(all(list(id), 'key_storage user_authentication'))
const CLAIMS_DESCRIPTION = list(
  fields({ path: list(id), ...all(id, 'mandatory sd svg_id visualisation'), display: DISPLAY })
)

/** The type metadata of an SD-JWT VC, with what TS12 adds to it. It is public, and the same for all credentials of a type. */
const UI_LABELS = all(
  list(fields({ lang: id, locale: id, value: text })),
  'affirmative_action_label denial_action_label transaction_title security_hint'
)
const TYPE_METADATA = {
  extends: party,
  ...all(shown, 'vct#integrity extends#integrity'),
  category: id,
  claims: CLAIMS_DESCRIPTION,
  transaction_data_types: record(
    fields({
      ...all(url, 'schema_uri claims_uri ui_labels_uri'),
      schema: party,
      ...all(shown, 'schema_uri#integrity claims_uri#integrity ui_labels_uri#integrity'),
      claims: CLAIMS_DESCRIPTION,
      ui_labels: fields(UI_LABELS),
    })
  ),
  // They can also be in a document of their own
  ...UI_LABELS,
}

const CONFIGURATION = fields({
  ...all(id, 'format scope doctype'),
  vct: party,
  ...all(
    list(id),
    'cryptographic_binding_methods_supported credential_signing_alg_values_supported cryptographic_suites_supported'
  ),
  proof_types_supported: record(
    fields({ proof_signing_alg_values_supported: list(id), key_attestations_required: KEY_ATTESTATIONS_REQUIRED })
  ),
  credential_metadata: fields({ display: DISPLAY, claims: CLAIMS_DESCRIPTION }),
  display: DISPLAY,
  claims: CLAIMS_DESCRIPTION,
})

const ENCRYPTION = fields({
  jwks: JWKS,
  jwk: JWK,
  ...all(id, 'alg enc zip encryption_required'),
  ...all(list(id), 'alg_values_supported enc_values_supported zip_values_supported'),
})

const CLIENT_METADATA = json(
  fields({
    client_name: text,
    ...all(url, 'logo_uri client_uri policy_uri tos_uri jwks_uri'),
    jwks: JWKS,
    vp_formats_supported: record(record(list(id))),
    encrypted_response_enc_values_supported: list(id),
  })
)

/** What the wallet says about itself. It is the same for all users. */
const WALLET_METADATA = json(
  fields({
    vp_formats_supported: record(record(list(id))),
    ...all(
      list(id),
      'client_id_prefixes_supported response_types_supported response_modes_supported request_object_signing_alg_values_supported authorization_encryption_alg_values_supported authorization_encryption_enc_values_supported'
    ),
  })
)

const AUTHORIZATION_DETAILS = json(
  list(
    fields({
      ...all(id, 'type format credential_configuration_id doctype'),
      vct: party,
      locations: list(party),
      // Can be anything, also the name of the user
      credential_identifiers: secret,
    })
  )
)

const GRANTS = fields({
  authorization_code: fields({ issuer_state: secret, authorization_server: party }),
  'urn:ietf:params:oauth:grant-type:pre-authorized_code': fields({
    'pre-authorized_code': secret,
    authorization_server: party,
    interval: id,
    user_pin_required: id,
    tx_code: fields({ ...all(id, 'input_mode length'), description: text }),
  }),
})

/** An mdoc or an SD-JWT VC, as it is or in an object. */
const issued: Rule = (value, redactor) => (isObject(value) ? fields({ credential }) : credential)(value, redactor)

/** The fields of all messages. They have different names, unless they mean the same. */
const MESSAGE: Record<string, Rule> = {
  // Never kept
  ...all(
    secret,
    'access_token refresh_token id_token code pre-authorized_code tx_code user_pin code_verifier client_secret client_assertion assertion password state issuer_state credential_identifier transaction_id notification_id response_code login_hint'
  ),

  // OAuth, and the errors of all protocols
  ...all(
    id,
    'grant_type token_type expires_in scope response_type response_mode code_challenge_method client_assertion_type prompt'
  ),
  ...all(text, 'error error_description message detail title reason'),
  ...all(url, 'error_uri redirect_uri request_uri'),
  ...all(party, 'client_id issuer resource'),
  dpop_jkt: shown,
  authorization_details: AUTHORIZATION_DETAILS,
  ...JWT_CLAIMS,

  // The metadata of an authorization server
  ...all(
    url,
    'authorization_endpoint token_endpoint pushed_authorization_request_endpoint challenge_endpoint registration_endpoint introspection_endpoint revocation_endpoint userinfo_endpoint end_session_endpoint interactive_authorization_endpoint jwks_uri service_documentation op_policy_uri op_tos_uri'
  ),
  ...all(
    list(id),
    'response_types_supported response_modes_supported grant_types_supported scopes_supported code_challenge_methods_supported dpop_signing_alg_values_supported token_endpoint_auth_methods_supported token_endpoint_auth_signing_alg_values_supported client_attestation_signing_alg_values_supported client_attestation_pop_signing_alg_values_supported client_id_prefixes_supported client_id_schemes_supported subject_types_supported id_token_signing_alg_values_supported authorization_details_types_supported request_object_signing_alg_values_supported'
  ),
  ...all(
    id,
    'authorization_response_iss_parameter_supported require_pushed_authorization_requests pre-authorized_grant_anonymous_access_supported require_signed_request_object request_uri_parameter_supported request_parameter_supported'
  ),
  ...all(JWKS, 'jwks'),
  keys: list(JWK),

  // Offers, and the metadata of a credential issuer
  credential_offer: json((value, redactor) => message(value, redactor)),
  credential_offer_uri: url,
  credential_issuer: party,
  credential_configuration_ids: list(id),
  grants: GRANTS,
  authorization_servers: list(party),
  ...all(
    url,
    'credential_endpoint nonce_endpoint deferred_credential_endpoint notification_endpoint batch_credential_endpoint'
  ),
  credential_request_encryption: ENCRYPTION,
  credential_response_encryption: ENCRYPTION,
  batch_credential_issuance: fields({ batch_size: id }),
  display: DISPLAY,
  credential_configurations_supported: record(CONFIGURATION),
  signed_metadata: jwt,
  issuer_info: PARTY_INFO,
  ...TYPE_METADATA,

  // Receiving a credential
  ...all(shown, 'c_nonce attestation_challenge'),
  ...all(id, 'c_nonce_expires_in credential_configuration_id format doctype interval event'),
  vct: party,
  event_description: text,
  proofs: fields(all(list(jwt), 'jwt attestation')),
  proof: fields({ proof_type: id, jwt, attestation: jwt }),
  credentials: list(issued),
  credential,

  // Asking for a presentation, and the response
  nonce: shown,
  dcql_query: DCQL,
  client_metadata: CLIENT_METADATA,
  ...all(url, 'response_uri client_metadata_uri'),
  ...all(id, 'request_uri_method client_id_scheme'),
  expected_origins: json(list(party)),
  transaction_data: json(list(transactionData)),
  verifier_info: PARTY_INFO,
  request: jwt,
  wallet_nonce: shown,
  wallet_metadata: WALLET_METADATA,
  vp_token: json(record(list(presentation))),
  response: jwe,

  // The protocol `org-iso-mdoc`
  deviceRequest,
}
const message = fields(MESSAGE)

const OTHER_PAYLOAD = fields(JWT_CLAIMS, claims)

/** By the `typ` in the header. */
const PAYLOADS: Record<string, Rule> = {
  'dpop+jwt': fields({ ...JWT_CLAIMS, htm: id, htu: url, nonce: shown }),
  'openid4vci-proof+jwt': fields({ ...JWT_CLAIMS, nonce: shown }),
  'oauth-client-attestation+jwt': fields({
    ...JWT_CLAIMS,
    sub: party,
    ...all(text, 'wallet_name wallet_version wallet_solution_certification_information'),
    wallet_link: url,
    cnf: fields({ jwk: JWK }),
    status: STATUS,
    client_status: fields({ status: STATUS, exp: id }),
  }),
  'oauth-client-attestation-pop+jwt': fields({ ...JWT_CLAIMS, ...all(shown, 'challenge nonce') }),
  'key-attestation+jwt': fields({
    ...JWT_CLAIMS,
    nonce: shown,
    attested_keys: list(JWK),
    ...all(list(id), 'key_storage user_authentication'),
    certification: url,
    status: STATUS,
    key_storage_status: fields({ status: STATUS, exp: id }),
  }),
  'kb+jwt': fields({ ...JWT_CLAIMS, nonce: shown, transaction_data_hashes_alg: id, amr: names, response_mode: id }),
  'dc+sd-jwt': CREDENTIAL,
  'vc+sd-jwt': CREDENTIAL,
  'oauth-authz-req+jwt': message,
  'openidvci-issuer-metadata+jwt': fields({ ...MESSAGE, sub: party }),
  'rc-wrp+jwt': REGISTRATION,
  'statuslist+jwt': fields({ ...JWT_CLAIMS, sub: url, ttl: id, status_list: fields({ bits: id }) }),
}

/** What is kept of the body of a request or a response. */
export function body(content: string, type: string | undefined, redactor: Redactor): LogValue {
  const trimmed = content.trim()
  const mediaType = type?.split(';')[0]?.trim().toLowerCase()
  if (mediaType === 'application/x-www-form-urlencoded') return queryOf(new URLSearchParams(trimmed), redactor)
  if (/^[[{]/.test(trimmed)) return json(message)(trimmed, redactor)
  if (/^eyJ[\w-]*\.[\w.-]*$/.test(trimmed)) return jwt(trimmed, redactor)
  return `[${/^[\w.+-]+\/[\w.+-]+$/.test(mediaType ?? '') ? mediaType : 'text'}, ${content.length} characters]`
}

export const describeData = (data: Record<string, unknown>, redactor: Redactor): LogValue => message(data, redactor)

/** The headers that say something about the protocol. The others are left out. */
const HEADERS: Record<string, Rule> = {
  ...all(text, 'accept content-type www-authenticate retry-after cache-control'),
  location: url,
  ...all(jwt, 'dpop oauth-client-attestation oauth-client-attestation-pop'),
  ...all(shown, 'dpop-nonce oauth-client-attestation-challenge'),
  authorization: (value, redactor) => {
    const [scheme = '', ...rest] = String(value).split(' ')
    if (rest.length === 0) return secret(value, redactor)
    redactor.hideSecret(rest.join(' '))
    return `${/^(DPoP|Bearer|Basic)$/i.test(scheme) ? scheme : HIDDEN} ${HIDDEN}`
  },
}

export function describeHeaders(headers: Headers, redactor: Redactor): Record<string, LogValue> {
  const kept: Record<string, LogValue> = {}
  headers.forEach((value, name) => {
    const rule = Object.hasOwn(HEADERS, name.toLowerCase()) ? HEADERS[name.toLowerCase()] : undefined
    if (rule) kept[name.toLowerCase()] = rule(value, redactor)
  })
  return kept
}

export const createRedactor = () =>
  new Redactor((name) => (Object.hasOwn(MESSAGE, name) ? (MESSAGE[name] ?? names) : names))
