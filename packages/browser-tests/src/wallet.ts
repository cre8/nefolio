import { randomInt } from 'node:crypto'
import { test as base, type CDPSession, expect, type Page } from '@playwright/test'

/** The passkeys of the browser. */
export interface Authenticator {
  /** How often a passkey was used to sign in or to confirm something. */
  uses: () => Promise<number>
  /** Whether the user proves who they are, such as with their finger. */
  setVerifies: (verifies: boolean) => Promise<void>
  /** How many passkeys it has. */
  count: () => Promise<number>
}

async function addAuthenticator(client: CDPSession): Promise<Authenticator> {
  await client.send('WebAuthn.enable')
  const { authenticatorId } = await client.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
    },
  })
  let uses = 0
  client.on('WebAuthn.credentialAsserted', () => uses++)
  return {
    uses: async () => uses,
    setVerifies: async (isUserVerified) => {
      await client.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified })
    },
    count: async () => (await client.send('WebAuthn.getCredentials', { authenticatorId })).credentials.length,
  }
}

export const test = base.extend<{ authenticator: Authenticator; problems: string[] }>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright reads from it what a fixture needs
  baseURL: async ({}, use) => use(process.env.WALLET_URL),

  /** An address for each test, as if the server were behind a proxy. Its limits would else count all of them together. */
  // biome-ignore lint/correctness/noEmptyPattern: see above
  extraHTTPHeaders: async ({}, use) =>
    use({ 'X-Forwarded-For': `10.${[0, 0, 0].map(() => randomInt(256)).join('.')}` }),

  /** What no user would see, but should never happen. Each test fails with it. */
  problems: [
    async ({ context }, use) => {
      const problems: string[] = []
      context.on('weberror', (error) => problems.push(`Uncaught: ${error.error().stack ?? error.error()}`))
      context.on('response', (response) => {
        // Those of an issuer or verifier are 502
        if (response.status() === 500) problems.push(`The server failed: ${response.url()}`)
      })
      await context.exposeBinding('reportViolation', (_, violation: string) => problems.push(violation))
      await context.addInitScript(() => {
        document.addEventListener('securitypolicyviolation', ({ effectiveDirective, blockedURI, sourceFile }) => {
          const { reportViolation } = window as unknown as { reportViolation: (violation: string) => void }
          reportViolation(`Content security policy: ${effectiveDirective} blocked ${blockedURI} in ${sourceFile}`)
        })
      })
      await use(problems)
      expect(problems).toEqual([])
    },
    { auto: true },
  ],

  authenticator: async ({ context, page }, use) => use(await addAuthenticator(await context.newCDPSession(page))),
})

export { expect }

const getLink = async (path: string) => {
  const response = await fetch(`${process.env.TEST_PARTIES_URL}${path}`)
  if (!response.ok) throw new Error(`${path}: ${response.status}`)
  return response.text()
}
/** The link of a new offer. The options are those of the test parties, see their `main.ts`. */
export const offer = (options = '') => getLink(`/offer?${options}`)
/** The link of a new request for a presentation, from a verifier that identifies itself. */
export const request = (options = '') => getLink(`/request?signed&${options}`)

/** Sheets are dialogs with their title as the name. */
export const sheet = (page: Page, name: string) => page.getByRole('dialog', { name, exact: true })
export const openTab = (page: Page, name: 'Overview' | 'Activity' | 'Settings') =>
  page.getByRole('navigation').getByRole('button', { name }).click()
/** The cards in the wallet. */
export const credentials = (page: Page, name: string | RegExp = /, (SD-JWT VC|mdoc)$/) =>
  page.getByRole('main').getByRole('listitem').getByRole('button', { name })

export async function createWallet(page: Page, name = 'My test wallet') {
  await page.goto('/')
  await page.getByLabel('Name of the wallet').fill(name)
  await page.getByRole('button', { name: 'Create with a passkey' }).click()
  await expect(page.getByRole('heading', { name })).toBeVisible()
}

/** Pastes a link, as there is no camera. */
export async function openLink(page: Page, link: string) {
  await page.getByRole('button', { name: 'Scan QR code' }).click()
  await sheet(page, 'Scan QR code').getByRole('button', { name: 'Paste a link' }).click()
  const paste = sheet(page, 'Paste a link')
  await paste.getByRole('textbox').fill(link)
  await paste.getByRole('button', { name: 'Open link' }).click()
}

export async function receive(page: Page, options = '') {
  await openLink(page, await offer(options))
  await sheet(page, 'Add to your wallet?').getByRole('button', { name: 'Add', exact: true }).click()
  await sheet(page, 'Added').getByRole('button', { name: 'Done' }).click()
}
