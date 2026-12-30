import { type CredentialView, type PresentationView, type Wallet, WalletError } from '@wallet/core'
import { inLanguage } from '@wallet/core/display'
import { exitCode, type KnownFailures, knownReason } from './verdict.ts'
import { createWallet, TIMEOUT_MS } from './wallet.ts'

/**
 * Runs the tests of Wallet QA (https://github.com/EUDIPLO/wallet-qa) against `@wallet/core`, each with its own wallet.
 * The questions for the tester are answered with what the wallet did, so not with how it looks in the app.
 *
 *     QA_URL=https://localhost:8443 pnpm --filter @wallet/conformance wallet-qa [--fast] [TEST_ID...]
 */
const QA_URL = process.env.QA_URL ?? 'https://localhost:8443'
/** How long verifiers may keep a status list, which is `STATUS_TTL` of EUDIPLO. By default it is not waited for. */
const STATUS_TTL_MS = Number(process.env.STATUS_TTL ?? 0) * 1000
/** EUDIPLO still accepts a credential for so long after it expired. */
const CLOCK_SKEW_MS = 65_000
/** More trust lists, as in the settings of the wallet. The public instance has a certificate of another authority. */
const TRUST_LISTS = (process.env.TRUST_LISTS ?? '').split(/\s+/).filter(Boolean)
const args = process.argv.slice(2)
/** Leaves out the tests that wait for a credential to expire, which takes 5 minutes. */
const fast = args.includes('--fast')
const only = args.filter((arg) => !arg.startsWith('--'))

const SLOW = ['I-SHORT-LIFE', 'P-EXPIRED']
const CANNOT_RUN: Record<string, string> = {
  'P-DCAPI-SDJWT': 'the Digital Credentials API needs a native app',
  'P-DCAPI-MDOC': 'the Digital Credentials API needs a native app',
  'P-PID-PROVIDER-SDJWT': 'it needs a PID of the PID provider test environment',
  'P-PID-PROVIDER-MDOC': 'it needs a PID of the PID provider test environment',
}
/** EUDIPLO keeps a status list for a while, also from the test before, so it depends on luck which status it sees. */
const CACHED_STATUS = 'the verifier still had the old status list'
const KNOWN_FAILURES: KnownFailures = {
  'I-NOKB': {
    problem: /Wallet completed a request that should have been rejected/,
    reason: 'the wallet accepts credentials without a key on purpose, and warns about them',
  },
  // Only when the wallet itself knew the status
  'P-REVOKED': { problem: /status revoked.*EUDIPLO accepted a credential/s, reason: CACHED_STATUS },
  'P-SUSPENDED': {
    problem: /status suspended.*(EUDIPLO accepted a credential|status valid.*"credential_suspended")/s,
    reason: CACHED_STATUS,
  },
}
/** The credentials that a test only describes in words, by the test that issues them. */
const PREREQUISITES: Record<string, string[]> = {
  'P-PID-EITHER': ['I-MIXED'],
  'P-PID-AGE-SDJWT': ['I-PID-SDJWT'],
  'P-EAA-PID': ['I-EAA-NOTX', 'I-PID-SDJWT'],
  'P-EAA-TWO': ['I-EAA-NOTX', 'I-EAA-TX'],
  'P-OR': ['I-EAA-NOTX', 'I-EAA-TX'],
  'P-AND': ['I-EAA-NOTX', 'I-EAA-TX'],
  'P-VALUES': ['I-EAA-NOTX'],
  'P-DECLINE': ['I-EAA-NOTX'],
  'R-NO-MATCH': ['I-EAA-NOTX'],
  'R-SIG': ['I-EAA-NOTX'],
  'R-ACCESS-UNTRUSTED': ['I-EAA-NOTX'],
  'R-HTTP-408': ['I-EAA-NOTX'],
  'R-HTTP-429': ['I-EAA-NOTX'],
  'R-HTTP-504': ['I-EAA-NOTX'],
}

interface Scenario {
  id: string
  availability: string
  unavailableReason?: string
  requires?: string[]
}
interface Run {
  id: string
  completed: boolean
  verdict?: string
  reason?: string
  attested?: boolean
  awaitingTester: boolean
  currentStep?: { id: string; state: string; interaction: { uri?: string; transactionCode?: string | null } }
  controls: { id: string; available: boolean; usedAt?: string }[]
  checklist: { id: string; ask: string; expect: string; answer: string | null; blocking?: boolean }[]
  steps: { assertions: { id: string; status: string; actual?: unknown }[] }[]
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function api<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${QA_URL}/v1${path}`, {
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`)
  return (await response.json()) as T
}

const ROOT = `${QA_URL}/trust/test-root.pem`
const createTestWallet = () =>
  createWallet([`access=${ROOT}`, `pid=${ROOT}`, `attestation=${ROOT}`, ...TRUST_LISTS], {
    requireTrustedVerifiers: true,
  })

/** What the wallet did in a run, as the answers to the questions of the checklist. Not set when it is not known. */
type Facts = Record<string, boolean>

async function hasLoadableImage(wallet: Wallet, { id }: CredentialView, url: string | undefined): Promise<boolean> {
  const image = url ? await wallet.fetchImage(id, url) : undefined
  return image?.headers.get('content-type')?.startsWith('image/') ?? false
}

async function describeCredentials(wallet: Wallet, added: CredentialView[]): Promise<Facts> {
  const labelled = (language: string) =>
    added.every(({ display = [], claimLabels = [] }) =>
      [inLanguage(display, [language]), ...claimLabels.map(({ names }) => inLanguage(names, [language]))].every(
        (entry) => entry?.locale?.startsWith(language)
      )
    )
  const looks = added.map((credential) => ({ credential, look: inLanguage(credential.display ?? [], ['en']) }))
  const images = await Promise.all(
    looks.map(({ credential, look }) => hasLoadableImage(wallet, credential, look?.backgroundImage))
  )
  const logos = await Promise.all(looks.map(({ credential, look }) => hasLoadableImage(wallet, credential, look?.logo)))
  return {
    'card-shown': added.length > 0 && looks.every(({ look }) => look?.name) && images.every(Boolean),
    'logo-background': added.length > 0 && images.every(Boolean) && logos.every(Boolean),
    'claims-shown': added.length > 0 && added.every(({ claims }) => Object.keys(claims).length > 0),
    'both-shown': added.length === 2,
    'labels-en': labelled('en'),
    'labels-de': labelled('de'),
  }
}

async function handleStep(options: {
  wallet: Wallet
  scenarioId: string
  uri: string
  txCode?: string
  facts: Facts
  log: string[]
}): Promise<void> {
  const { wallet, scenarioId, uri, txCode, facts, log } = options
  const present = async (view: PresentationView) => {
    facts['verifier-shown'] = view.verifier.name !== undefined && view.queries.length > 0
    facts['one-only'] = view.choices.every((alternatives) => alternatives[0]?.length === 1)
    log.push(
      `request of ${view.verifier.name}: ${view.choices.map((ids) => ids.map((id) => id.join('+')).join(' or '))}`
    )
    return wallet.approve(view.id)
  }
  const before = new Set((await wallet.listCredentials()).map(({ id }) => id))
  const added = async () => (await wallet.listCredentials()).filter(({ id }) => !before.has(id))

  try {
    const view = await wallet.receiveRequest(uri)
    if (view.type === 'issuer') throw new Error('Not a request')
    if (view.type === 'presentation') {
      facts.refused = !view.satisfiable
      facts['no-data'] = view.satisfiable
      if (!view.satisfiable || scenarioId === 'P-DECLINE') {
        await wallet.decline(view.id)
        facts['back-to-start'] = (await wallet.listCredentials()).length === before.size
        log.push(view.satisfiable ? 'declined' : 'no matching credential')
        return
      }
      facts.informed = false
      await present(view)
      log.push('presented')
      return
    }

    facts['tx-asked'] = view.txCode !== undefined
    if (scenarioId === 'I-EAA-TX-WRONG') {
      facts['wrong-reported'] = await wallet.approve(view.id, { txCode: '0000' }).then(
        () => false,
        ({ message }: Error) => log.push(`wrong code: ${message}`) > 0
      )
    }
    const result = await wallet.approve(view.id, { txCode })
    facts['retry-possible'] = true
    facts['pid-asked'] = result.type === 'presentation_required'
    if (result.type === 'presentation_required') await present(result.request)
    const credentials = await added()
    Object.assign(facts, await describeCredentials(wallet, credentials))
    log.push(
      `received ${credentials.map(({ name, trust }) => `${name}${trust.trusted ? ' (trusted)' : ''}`).join(', ')}`
    )
  } catch (error) {
    if (!(error instanceof WalletError)) throw error
    log.push(`${error.code}: ${error.message}`)
    // Only right when that is what is tested. Otherwise it would look like the refusal that the test expects
    if (error.code === 'untrusted' && scenarioId !== 'R-ACCESS-UNTRUSTED') return
    Object.assign(facts, { refused: true, informed: true, 'error-shown': true, 'no-crash': false })
    facts['no-data'] ??= false
    facts['not-stored'] = (await added()).length === 0
  }
}

async function drive(options: { wallet: Wallet; workspace: string; scenarioId: string; log: string[] }): Promise<Run> {
  const { wallet, workspace, scenarioId, log } = options
  const facts: Facts = {}
  let { id } = await api<Run>(`/workspaces/${workspace}/runs`, {
    scenarioId,
    // The issuer can't see that the wallet refused this offer, so the test only ends with its time
    timeoutSeconds: scenarioId === 'I-NOKB' ? 20 : 900,
  })
  id = encodeURIComponent(id)
  const handled = new Set<string>()
  const deadline = Date.now() + (SLOW.includes(scenarioId) ? 480_000 : 40_000 + 2 * STATUS_TTL_MS)

  const waitForExpiry = async () => {
    const last = Math.max(0, ...(await wallet.listCredentials()).map(({ validUntil }) => validUntil ?? 0))
    const time = last - Date.now() + 1000
    // EUDIPLO rounds the expiry up to the full hour, unless the credential configuration says otherwise
    if (time > 330_000) throw new Error(`The credential only expires at ${new Date(last).toISOString()}`)
    await wait(Math.max(0, time))
  }

  let run = await api<Run>(`/runs/${id}`)
  while (!run.completed && Date.now() < deadline) {
    const step = run.currentStep
    if (step?.state === 'awaiting_wallet' && step.interaction.uri && !handled.has(step.id)) {
      handled.add(step.id)
      const control = run.controls.find(({ available, usedAt }) => available && !usedAt)
      if (control) {
        await api(`/runs/${id}/controls/${control.id}`, {})
        const statuses = Object.values(await wallet.credentialStatuses())
        facts['revoked-shown'] = statuses.includes('revoked')
        log.push(`${control.id}, status ${statuses}`)
        await wait(STATUS_TTL_MS)
      }
      if (scenarioId === 'P-EXPIRED' && handled.size === 2) {
        await waitForExpiry()
        await wait(CLOCK_SKEW_MS)
      }
      const { uri, transactionCode } = step.interaction
      await handleStep({ wallet, scenarioId, uri, txCode: transactionCode ?? undefined, facts, log })
      if (scenarioId === 'I-SHORT-LIFE') {
        await waitForExpiry()
        facts['expired-marked'] = (await wallet.listCredentials()).every(
          ({ validUntil = 0 }) => validUntil < Date.now()
        )
      }
    } else if (handled.size > 0) {
      const answers = run.checklist
        .filter(({ id, answer }) => answer === null && facts[id] !== undefined)
        .map(({ id }) => [id, { answer: facts[id] ? 'yes' : 'no' }])
      // Answers are only accepted while the run is open, and the server may just have finished it
      if (answers.length > 0) await api(`/runs/${id}/answers`, { answers: Object.fromEntries(answers) }).catch(() => {})
    }
    await wait(400)
    run = await api<Run>(`/runs/${id}`)
  }
  return run
}

async function test(scenario: Scenario, workspace: string): Promise<{ verdict: string; report: string }> {
  const { id: scenarioId } = scenario
  const skipped = scenario.availability !== 'ready' ? scenario.unavailableReason : CANNOT_RUN[scenarioId]
  if (skipped) return { verdict: 'skipped', report: `skipped  ${scenarioId}: ${skipped}` }

  const wallet = createTestWallet()
  const log: string[] = []
  for (const prerequisite of scenario.requires ?? PREREQUISITES[scenarioId] ?? []) {
    await drive({ wallet, workspace, scenarioId: prerequisite, log: [] })
    if ((await wallet.listCredentials()).length === 0) throw new Error(`The prerequisite ${prerequisite} failed`)
  }
  const run = await drive({ wallet, workspace, scenarioId, log })
  const wrong = [
    ...run.steps.flatMap(({ assertions }) =>
      assertions.filter(({ status }) => status === 'failed').map(({ id, actual }) => `${id}: ${JSON.stringify(actual)}`)
    ),
    ...run.checklist
      .filter(({ answer, expect }) => answer !== null && answer !== expect)
      .map(({ ask, answer }) => `${ask} ${answer}`),
  ]
  // Those that are left when a test ends early, so they are no problem of their own
  const unanswered = run.checklist.filter(({ answer }) => answer === null).map(({ ask }) => `${ask} not answered`)
  const lines = [...log, ...[...wrong, ...unanswered].map((problem) => `! ${problem}`)]
    .map((line) => `\n           ${line}`)
    .join('')
  const known = run.verdict === 'failed' ? knownReason(KNOWN_FAILURES, scenarioId, wrong, log.join('\n')) : undefined
  const verdict = known ? 'known' : (run.verdict ?? 'unfinished')
  return {
    verdict,
    report: `${verdict.padEnd(8)} ${scenarioId}: ${known ?? run.reason ?? run.currentStep?.state}${run.attested ? ' (only by the checklist)' : ''}${lines}`,
  }
}

const catalog = await api<{ scenarios?: Scenario[]; sections?: { scenarios: Scenario[] }[] }>('/scenarios')
const scenarios = (catalog.scenarios ?? catalog.sections?.flatMap(({ scenarios }) => scenarios) ?? []).filter(
  ({ id }) => (only.length === 0 || only.includes(id)) && !(fast && SLOW.includes(id))
)
const unknown = only.filter((id) => !scenarios.some((scenario) => scenario.id === id))
if (unknown.length > 0) throw new Error(`Wallet QA has no test ${unknown.join(', ')}`)
const { id: workspace } = await api<{ id: string }>('/workspaces', { wallet: { name: 'Nefolio' } })
const results = await Promise.all(
  scenarios.map((scenario) =>
    test(scenario, workspace).catch((error: Error) => ({
      verdict: 'crashed',
      report: `crashed  ${scenario.id}: ${error.message}`,
    }))
  )
)
for (const { report } of results.toSorted((a, b) => a.report.localeCompare(b.report))) console.log(report)
const counts = [...new Set(results.map(({ verdict }) => verdict))].map(
  (verdict) => `${results.filter((result) => result.verdict === verdict).length} ${verdict}`
)
console.log(`\n${counts.join(', ')}`)
process.exitCode = exitCode(results.map(({ verdict }) => verdict))
