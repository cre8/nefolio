import type { ApproveResult, PresentationView, Wallet } from '@wallet/core'
import { exitCode, type KnownFailures, knownReason } from './verdict.ts'
import { createWallet, REDIRECT_URI, TIMEOUT_MS } from './wallet.ts'

/**
 * Receives every credential of the EUDI playground (https://github.com/cre8/playground) with `@wallet/core`, and presents
 * them for each of its use cases, with every alternative that the wallet offers.
 *
 *     PLAYGROUND_URL=http://localhost:8080 pnpm --filter @wallet/conformance playground
 */
const PLAYGROUND_URL = process.env.PLAYGROUND_URL ?? 'http://localhost:8080'

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString()

/** What the pages of the playground send. The mDL is last, as its issuer asks for the PID. */
const CREDENTIALS: { credentialId: string; [option: string]: unknown }[] = [
  {
    credentialId: 'pid',
    claims: {
      ...{ given_name: 'ERIKA', family_name: 'MUSTERMANN', birthdate: '1984-08-12', nationalities: ['DE'] },
      ...{ age_birth_year: 1984, age_in_years: 42, place_of_birth: { locality: 'BERLIN' } },
      age_equal_or_over: { '12': true, '14': true, '16': true, '18': true, '21': true, '65': false },
      address: { street_address: 'HEIDESTRASSE 17', locality: 'KÖLN', country: 'DE', postal_code: '51147' },
      ...{ issuing_authority: 'DE', issuing_country: 'DE', source_document_type: 'id_card' },
    },
    // EUDIPLO no longer accepts the default of the playground for this offer
    preferredAuthServer: process.env.PID_AUTH_SERVER,
  },
  {
    credentialId: 'loyalty-card',
    useTxCode: true,
    claims: {
      ...{
        member_id: 'FL-1',
        membership_tier: 'Gold',
        organization_name: 'FitLife Health Club',
        issuing_country: 'DE',
      },
      ...{ join_date: day(0).slice(0, 10), valid_until: day(365).slice(0, 10) },
    },
  },
  {
    credentialId: 'event-access-attestation',
    claims: {
      ...{ event_name: 'Conference', event_date: day(7).slice(0, 10), event_location: 'Berlin' },
      ...{ access_type: 'full_access', verified_at: day(0), valid_until: day(90) },
    },
  },
  { credentialId: 'honorary-engagement-card' },
  {
    credentialId: 'first-aid-certificate',
    claims: {
      ...{ given_name: 'ERIKA', family_name: 'MUSTERMANN', course_type: 'Erste Hilfe', certificate_id: 'EH-1' },
      ...{ training_provider: 'Test', course_date: day(-10).slice(0, 10), valid_until: day(300).slice(0, 10) },
    },
  },
  { credentialId: 'university-diploma' },
  { credentialId: 'mdl-issuance' },
]
const NO_DIPLOMA = { problem: /No credential matches/, reason: 'it needs the university diploma' }
const KNOWN_FAILURES: KnownFailures = {
  'university-diploma': { problem: /Someone has to sign in/, reason: 'a person has to sign in to get it' },
  'job-portal': NO_DIPLOMA,
  'job-portal-full': NO_DIPLOMA,
  'masters-application': NO_DIPLOMA,
}
/** The playground doesn't issue what these ask for. */
const NOT_ISSUED = /^supplier-onboarding$/
/** A game, which is not there to test wallets. */
const IGNORED = /^eudimon-/

async function api<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${PLAYGROUND_URL}/api${path}`, {
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`)
  return (await response.json()) as T
}

/** Opens the page of the issuer as a browser would. It only gets through when that page signs in by itself. */
async function signIn(start: string): Promise<string> {
  let url = start
  for (let count = 0; count < 10; count++) {
    const location = (await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) })).headers.get(
      'location'
    )
    if (!location) throw new Error(`Someone has to sign in at ${new URL(url).host}`)
    url = new URL(location, url).href
    if (url.startsWith(REDIRECT_URI)) return url
  }
  throw new Error('Too many redirects')
}

const describe = ({ verifier: { name, identifier, trust, registration }, queries }: PresentationView) => {
  const issues = registration?.issues.length ? `, over-asking: ${registration.issues.join('; ')}` : ''
  const claims = queries.map(({ queryId, options }) => {
    const disclosed = options[0]?.disclosedClaims ?? {}
    return `${queryId}(${Object.keys(options[0]?.format === 'mso_mdoc' ? Object.assign({}, ...Object.values(disclosed)) : disclosed)})`
  })
  return `${name ?? identifier}${trust.trusted ? ' (trusted)' : ''}${registration ? `, registered${registration.valid ? '' : `, but ${registration.reason}`}` : ''}${issues}: ${claims.join(', ')}`
}

const verdicts: string[] = []
const report = (id: string, action: () => Promise<string>) =>
  action().then(
    (text) => {
      verdicts.push('passed')
      console.log(`passed  ${id}: ${text}`)
    },
    ({ message }: Error) => {
      const known = knownReason(KNOWN_FAILURES, id, [message])
      verdicts.push(known ? 'known' : 'failed')
      console.log(known ? `known   ${id}: ${known} (${message})` : `failed  ${id}: ${message}`)
    }
  )

async function receive(wallet: Wallet, credential: (typeof CREDENTIALS)[number]): Promise<string> {
  const { uri, sessionId, txCode } = await api<{ uri: string; sessionId: string; txCode?: string }>(
    '/issue',
    credential
  )
  const view = await wallet.receiveRequest(uri)
  let result: ApproveResult = await wallet.approve(view.id, { txCode })
  let how = txCode ? 'with a code' : 'without a code'
  if (result.type === 'presentation_required') {
    how = `after presenting to ${describe(result.request)}`
    result = await wallet.approve(result.request.id)
  }
  if (result.type === 'authorization') {
    how = 'after signing in'
    result = await wallet.completeAuthorization(await signIn(result.url))
  }
  if (result.type !== 'offer') throw new Error('The wallet received nothing')
  const { status } = await api<{ status: string }>(`/session/${sessionId}`)
  if (status === 'failed') throw new Error('The wallet has the credential, but the session of the issuer failed')
  return `${result.credentials.map(({ name }) => name)} ${how}, session ${status}`
}

async function present(wallet: Wallet, useCase: string): Promise<string> {
  const request = async () => {
    const { crossDeviceUri, sessionId } = await api<{ crossDeviceUri: string; sessionId: string }>('/verify', {
      useCase,
    })
    const view = await wallet.receiveRequest(crossDeviceUri)
    if (view.type !== 'presentation') throw new Error('This is not a presentation request')
    return { view, sessionId }
  }
  const first = await request()
  if (!first.view.satisfiable) {
    await wallet.decline(first.view.id)
    if (NOT_ISSUED.test(useCase)) return 'declined, as the playground does not issue what it asks for'
    throw new Error('No credential matches')
  }

  // Every alternative at least once
  const rounds = Math.max(...first.view.choices.map(({ length }) => length))
  for (let round = 0; round < rounds; round++) {
    const { view, sessionId } = round === 0 ? first : await request()
    await wallet.approve(view.id, { choices: view.choices.map(({ length }) => Math.min(round, length - 1)) })
    const { status } = await api<{ status: string }>(`/session/${sessionId}`)
    if (status !== 'completed') throw new Error(`Alternative ${round + 1}: the session is ${status}`)
  }
  return `${rounds > 1 ? `${rounds} alternatives, ` : ''}${describe(first.view)}`
}

const wallet = createWallet((process.env.TRUST_LISTS ?? '').split(/\s+/).filter(Boolean))
for (const credential of CREDENTIALS) await report(credential.credentialId, () => receive(wallet, credential))
const useCases = (await api<{ id: string }[]>('/use-cases')).filter(({ id }) => !IGNORED.test(id))
if (useCases.length === 0) throw new Error('The playground has no use cases')
for (const { id } of useCases) await report(id, () => present(wallet, id))
process.exitCode = exitCode(verdicts)
