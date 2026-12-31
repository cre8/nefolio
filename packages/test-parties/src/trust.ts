import { deflateSync } from 'node:zlib'
import { base64url, generateKeyPair, SignJWT } from 'jose'
import { type Authority, createAuthority } from './certificate.ts'

/**
 * The authorities behind the test issuer and verifier: a scheme operator that publishes trust lists (ETSI TS 119 602),
 * and a registrar that says what the parties registered (ETSI TS 119 475).
 */

export type TrustListId = 'pid' | 'access' | 'registration'

const ETSI = 'http://uri.etsi.org/19602'
/** The names of ETSI for each list, with the inconsistencies and the typo that are in the specification. */
const LISTS: Record<TrustListId, { type: string; service: string; scheme: string; approach?: string }> = {
  pid: { type: 'EUPIDProvidersList', service: 'PID', scheme: 'PIDProviders', approach: 'PIDProvidersList' },
  access: { type: 'EUWRPACProvidersList', service: 'WRPAC', scheme: 'WRPACProvidersList' },
  registration: {
    type: 'EUWRPRCProvidersList',
    service: 'WRPRC',
    scheme: 'WRPRCProvidersList',
    approach: 'WRPRCrovidersList',
  },
}

const DAY_MS = 24 * 60 * 60 * 1000
const now = () => Math.floor(Date.now() / 1000)
const text = (value: string) => [{ lang: 'en', value }]
const uri = (uriValue: string) => [{ lang: 'en', uriValue }]

const VCT = 'urn:eudi:pid:1'
const DOCTYPE = 'eu.europa.ec.eudi.pid.1'

/** The identifier of the organization that runs the test parties. It is in their certificates and registration. */
export const ORGANIZATION_ID = 'VATDE-123456789'
export const organization = (name: string) => `C=DE, O=${name}, 2.5.4.97=${ORGANIZATION_ID}, CN=${name}`

export async function createTrustInfrastructure(baseUrl: string) {
  const authorities: Record<TrustListId, Authority> = {
    pid: await createAuthority('C=DE, O=Test PID Authority, CN=Test PID CA'),
    access: await createAuthority('C=DE, O=Test Access Authority, CN=Test Access CA'),
    registration: await createAuthority('C=DE, O=Test Registrar, CN=Test Registrar CA'),
  }
  const operator = await createAuthority('C=DE, O=Test Scheme Operator, CN=Test Scheme Operator CA')
  const createSigner = async (authority: Authority, subject: string) => {
    const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true })
    return { privateKey, x5c: [await authority.issue(publicKey, subject)] }
  }
  const operatorSigner = await createSigner(operator, 'C=DE, O=Test Scheme Operator, CN=Test Trust Lists')
  // So that the wallet can also be told to expect the authority of the signer
  operatorSigner.x5c.push(operator.certificate)
  const registrarSigner = await createSigner(authorities.registration, 'C=DE, O=Test Registrar, CN=Test Registrar')
  const credentialStatusSigner = await createSigner(authorities.pid, 'C=DE, O=Test PID Issuer, CN=Test Status List')

  /** What a test can change to see how the wallet handles it. */
  const faults = { expiredTrustLists: false, revokedRegistration: false, credentialStatus: 0 }

  async function trustList(id: TrustListId): Promise<string> {
    const { type, service, scheme, approach = scheme } = LISTS[id]
    const issued = Date.now() - (faults.expiredTrustLists ? 60 * DAY_MS : 0)
    const address = {
      StreetAddress: 'Test Street 1',
      Locality: 'Berlin',
      PostalCode: '10115',
      Country: 'DE',
      lang: 'en',
    }
    const { certificate } = authorities[id]
    const names = { pid: 'Test PID Authority', access: 'Test Access Authority', registration: 'Test Registrar' }
    const list = {
      LoTE: {
        ListAndSchemeInformation: {
          LoTEVersionIdentifier: 1,
          LoTESequenceNumber: 1,
          LoTEType: `${ETSI}/LoTEType/${type}`,
          SchemeOperatorName: text('Test Scheme Operator'),
          SchemeOperatorAddress: {
            SchemeOperatorPostalAddress: [address],
            SchemeOperatorElectronicAddress: [...uri('mailto:trust@parties.example'), ...uri(baseUrl)],
          },
          SchemeName: text(`EU:Test list of ${service} providers`),
          SchemeInformationURI: uri(baseUrl),
          StatusDeterminationApproach: `${ETSI}/${approach}/StatusDetn/EU`,
          SchemeTypeCommunityRules: uri(`${ETSI}/${scheme}/schemerules/EU`),
          SchemeTerritory: 'EU',
          PolicyOrLegalNotice: [{ LoTEPolicy: { lang: 'en', uriValue: baseUrl } }],
          ListIssueDateTime: new Date(issued).toISOString(),
          NextUpdate: new Date(issued + 30 * DAY_MS).toISOString(),
        },
        TrustedEntitiesList: [
          {
            TrustedEntityInformation: {
              TEName: text(names[id]),
              TEAddress: {
                TEPostalAddress: [address],
                TEElectronicAddress: [...uri('mailto:trust@parties.example'), ...uri(baseUrl)],
              },
              TEInformationURI: uri(`${ETSI}/ListOfTrustedEntities/${service}Provider/DE`),
            },
            TrustedEntityServices: ['Issuance', 'Revocation'].map((kind) => ({
              ServiceInformation: {
                ServiceTypeIdentifier: `${ETSI}/SvcType/${service}/${kind}`,
                ServiceName: text(`${names[id]} ${kind}`),
                ServiceDigitalIdentity: { X509Certificates: [{ val: certificate }] },
              },
            })),
          },
        ],
      },
    }
    return new SignJWT(list)
      .setProtectedHeader({ alg: 'ES256', typ: 'JOSE', x5c: operatorSigner.x5c, iat: now() })
      .sign(operatorSigner.privateKey)
  }

  /** A certificate that says what a party registered, base64url encoded as it is sent. */
  async function registrationCertificate(name: string, role: 'issuer' | 'verifier') {
    const attestations = [
      { format: 'dc+sd-jwt', meta: { vct_values: [VCT] }, claim: [['given_name'], ['birthdate']] },
      {
        format: 'dc+sd-jwt',
        meta: { vct_values: [`${baseUrl}/issuer/types/card`] },
        claim: [['holder'], ['account_ending']],
      },
      {
        format: 'mso_mdoc',
        meta: { doctype_value: DOCTYPE },
        claim: [
          [DOCTYPE, 'given_name'],
          [DOCTYPE, 'birth_date'],
        ],
      },
    ]
    const jwt = await new SignJWT({
      name,
      sub_ln: `${name} GmbH`,
      sub: ORGANIZATION_ID,
      country: 'DE',
      registry_uri: `${baseUrl}/registrar`,
      srv_description: [text(role === 'issuer' ? 'Issues test PIDs' : 'Tests wallets')],
      entitlements: [
        `https://uri.etsi.org/19475/Entitlement/${role === 'issuer' ? 'PID_Provider' : 'Service_Provider'}`,
      ],
      privacy_policy: `${baseUrl}/privacy`,
      info_uri: baseUrl,
      support_uri: `${baseUrl}/support`,
      supervisory_authority: {
        email: 'supervisor@parties.example',
        phone: '+49 30 5550100',
        uri: `${baseUrl}/supervisor`,
      },
      policy_id: ['0.4.0.19475.3.1'],
      certificate_policy: `${baseUrl}/policy`,
      status: { status_list: { idx: 0, uri: `${baseUrl}/registrar/status-list` } },
      ...(role === 'issuer'
        ? { provides_attestations: attestations.map(({ format, meta }) => ({ format, meta })) }
        : {
            purpose: text('To check that you are old enough for this test'),
            credentials: attestations.map(({ claim, ...credential }) => ({
              ...credential,
              claim: claim.map((path) => ({ path })),
            })),
            intended_use_id: 'age-check',
          }),
      iat: now(),
      exp: now() + 30 * 24 * 60 * 60,
    })
      .setProtectedHeader({ alg: 'ES256', typ: 'rc-wrp+jwt', x5c: registrarSigner.x5c, iat: now() })
      .sign(registrarSigner.privateKey)
    return { format: 'registration_cert', data: base64url.encode(jwt) }
  }

  const signStatusList = (path: string, bytes: Uint8Array, bits: 1 | 2, { privateKey, x5c }: typeof registrarSigner) =>
    new SignJWT({ status_list: { bits, lst: base64url.encode(deflateSync(bytes)) } })
      .setProtectedHeader({ alg: 'ES256', typ: 'statuslist+jwt', x5c })
      .setSubject(baseUrl + path)
      .setIssuedAt()
      .setExpirationTime('1d')
      .sign(privateKey)
  const statusList = () =>
    signStatusList('/registrar/status-list', new Uint8Array([faults.revokedRegistration ? 1 : 0]), 1, registrarSigner)
  /**
   * Two bits per credential, so that they can also be suspended. All have the status in `faults`, except for those that are
   * revoked. It has space for later ones from the start, as a wallet keeps a list for some time and would not find them.
   */
  function credentialStatusList(count: number, revoked: Set<number>) {
    const bytes = new Uint8Array(Math.max(4096, Math.ceil(count / 4)))
    for (let idx = 0; idx < bytes.length * 4; idx++) {
      const status = revoked.has(idx) ? 1 : faults.credentialStatus
      // The first status is in the lowest bits
      bytes[idx >> 2] = (bytes[idx >> 2] ?? 0) | (status << ((idx % 4) * 2))
    }
    return signStatusList('/issuer/status-list', bytes, 2, credentialStatusSigner)
  }

  return {
    authorities,
    faults,
    trustList,
    registrationCertificate,
    statusList,
    credentialStatusList,
    /** Where the wallet finds the trust lists. */
    trustListUrls: (Object.keys(LISTS) as TrustListId[]).map((id) => `${baseUrl}/trust/${id}.jwt`),
  }
}
