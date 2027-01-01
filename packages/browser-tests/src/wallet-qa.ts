import { expect } from '@playwright/test'

/** The one that a wallet trusts after **Use this setup**, see `PRESETS` in `apps/api/src/own-settings.ts`. */
const QA_URL = 'https://conformance.eudiplo.com'

interface RunView {
  id: string
  completed: boolean
  verdict?: string
  reason?: string
  currentStep?: { id: string; state: string; interaction: { uri?: string; transactionCode?: string | null } }
  checklist: { id: string; answer: string | null }[]
  steps: { assertions: { id: string; status: string; actual?: unknown }[] }[]
}

async function api<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${QA_URL}/v1${path}`, {
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) throw new Error(`Wallet QA, ${path}: ${response.status} ${await response.text()}`)
  return (await response.json()) as T
}

/** A test of Wallet QA, of which the browser plays the tester. */
export interface Run {
  /** Waits for the next step, and returns what the tester opens with the wallet. */
  nextStep: () => Promise<{ uri: string; transactionCode: string }>
  /** Presses one of the buttons for the tester, such as the one that revokes the credential. */
  press: (control: string) => Promise<void>
  /** Answers the checklist, with what the test saw on the screen, and expects that Wallet QA lets the wallet pass. */
  passes: (answers: Record<string, 'yes' | 'no'>) => Promise<void>
}

export async function startRun(scenarioId: string): Promise<Run> {
  const workspace = await api<{ id: string }>('/workspaces', { wallet: { name: 'Nefolio', platform: 'Web' } })
  const { id } = await api<RunView>(`/workspaces/${workspace.id}/runs`, { scenarioId, timeoutSeconds: 300 })
  const view = () => api<RunView>(`/runs/${id}`)
  const opened = new Set<string>()

  return {
    nextStep: async () => {
      let step: RunView['currentStep']
      await expect
        .poll(async () => {
          step = (await view()).currentStep
          return step?.state === 'awaiting_wallet' && Boolean(step.interaction.uri) && !opened.has(step.id)
        }, `${scenarioId} has another step`)
        .toBe(true)
      if (!step?.interaction.uri) throw new Error('No step')
      opened.add(step.id)
      return { uri: step.interaction.uri, transactionCode: step.interaction.transactionCode ?? '' }
    },
    press: async (control) => {
      await api(`/runs/${id}/controls/${control}`, {})
    },
    passes: async (answers) => {
      const { checklist } = await view()
      // So that a new question of Wallet QA is noticed, and not only waited for
      expect(Object.keys(answers).sort(), 'the questions of Wallet QA').toEqual(checklist.map(({ id }) => id).sort())
      await api(`/runs/${id}/answers`, {
        answers: Object.fromEntries(Object.entries(answers).map(([question, answer]) => [question, { answer }])),
      })
      await expect.poll(async () => (await view()).completed, `${scenarioId} ends`).toBe(true)
      const { verdict, reason, steps } = await view()
      const failed = steps.flatMap(({ assertions }) => assertions.filter(({ status }) => status === 'failed'))
      expect({ verdict, failed }, reason).toEqual({ verdict: 'passed', failed: [] })
    },
  }
}
