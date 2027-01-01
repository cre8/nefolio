import type { Page } from '@playwright/test'
import { createWallet, credentials, expect, openLink, openTab, sheet, test } from './wallet.ts'
import { startRun } from './wallet-qa.ts'

// `packages/conformance` runs all tests of Wallet QA, but without a screen. These are some of them as a tester would do
// them, so each answer for the checklist is something that the test first saw in the web app.

test.beforeEach(async ({ page, authenticator: _ }) => {
  await createWallet(page)
  await openTab(page, 'Settings')
  await page.getByRole('button', { name: 'Use this setup' }).click()
  await expect(page.getByRole('status')).toHaveText('In use')
  await openTab(page, 'Overview')
})

/** The name of the card and its picture, which has to be loaded. */
async function seesCard(page: Page, name: string) {
  const card = credentials(page, name)
  await expect(card).toBeVisible()
  const picture = card.locator('img').last()
  await expect(picture).toBeVisible()
  await expect.poll(() => picture.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0)
}

/** Adds what is offered, which has to be from a trusted issuer. */
async function add(page: Page, { uri, transactionCode }: { uri: string; transactionCode: string }) {
  await openLink(page, uri)
  const offered = sheet(page, 'Add to your wallet?')
  await expect(offered.getByText('Trusted.')).toBeVisible()
  if (transactionCode) await offered.getByRole('textbox').fill(transactionCode)
  await offered.getByRole('button', { name: 'Add', exact: true }).click()
  await sheet(page, 'Added').getByRole('button', { name: 'Done' }).click()
}

/** Receives what another test issues. */
const receive = async (page: Page, scenarioId: string) => add(page, await (await startRun(scenarioId)).nextStep())

for (const { id, title, card } of [
  { id: 'SDJWT', title: 'PID', card: 'PID, SD-JWT VC' },
  { id: 'MDOC', title: 'PID (mdoc)', card: 'PID (mdoc), mdoc' },
]) {
  test(`I-PID-${id}: receives a PID`, async ({ page }) => {
    const run = await startRun(`I-PID-${id}`)
    await add(page, await run.nextStep())
    await seesCard(page, card)
    await credentials(page, card).click()
    const details = sheet(page, title)
    await expect(details.getByRole('definition').filter({ hasText: 'MUSTERMANN' }).first()).toBeVisible()
    // A claim without a label would have its name in the credential, such as `given_name`
    await expect(details.getByRole('term').filter({ hasText: '_' })).toHaveCount(0)
    await run.passes({ 'card-shown': 'yes', 'claims-shown': 'yes' })
  })

  test(`P-PID-ONE-${id}: shares only the given name`, async ({ page }) => {
    await receive(page, `I-PID-${id}`)
    const run = await startRun(`P-PID-ONE-${id}`)
    await openLink(page, (await run.nextStep()).uri)
    const asked = sheet(page, 'Share your data?')
    await expect(asked.getByText('Unverified - Wallet QA', { exact: true })).toBeVisible()
    await expect(asked.getByText('Trusted.')).toBeVisible()
    await expect(asked.getByRole('definition')).toHaveText(['ERIKA'])
    await asked.getByRole('button', { name: 'Share' }).click()
    await expect(sheet(page, 'Shared')).toBeVisible()
    await run.passes({ 'verifier-shown': 'yes' })
  })
}

test('I-EAA-TX-WRONG: asks again after a wrong transaction code', async ({ page }) => {
  const run = await startRun('I-EAA-TX-WRONG')
  const { uri, transactionCode } = await run.nextStep()
  await openLink(page, uri)
  const offered = sheet(page, 'Add to your wallet?')
  await offered.getByRole('textbox').fill('0000')
  await offered.getByRole('button', { name: 'Add', exact: true }).click()
  await expect(offered.getByRole('alert')).toContainText('did not accept the code')
  await offered.getByRole('textbox').fill(transactionCode)
  await offered.getByRole('button', { name: 'Add', exact: true }).click()
  await sheet(page, 'Added').getByRole('button', { name: 'Done' }).click()
  await seesCard(page, 'Event Access Pass, SD-JWT VC')
  await run.passes({ 'wrong-reported': 'yes', 'retry-possible': 'yes', 'card-shown': 'yes' })
})

test('I-AUTH-PID: shares the PID to get a driving licence', async ({ page }) => {
  await receive(page, 'I-PID-SDJWT')
  const run = await startRun('I-AUTH-PID')
  await openLink(page, (await run.nextStep()).uri)
  const offered = sheet(page, 'Add to your wallet?')
  await offered.getByRole('button', { name: 'Continue' }).click()
  const asked = sheet(page, 'Share your data?')
  await expect(asked.getByText('The issuer asks for this first')).toBeVisible()
  await asked.getByRole('button', { name: 'Share' }).click()
  await sheet(page, 'Added').getByRole('button', { name: 'Done' }).click()
  await seesCard(page, 'Driving Licence, mdoc')
  await run.passes({ 'pid-asked': 'yes', 'card-shown': 'yes' })
})

test('P-DECLINE: shares nothing when the user declines', async ({ page, authenticator }) => {
  await receive(page, 'I-EAA-NOTX')
  const run = await startRun('P-DECLINE')
  await openLink(page, (await run.nextStep()).uri)
  await sheet(page, 'Share your data?').getByRole('button', { name: 'Decline' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(credentials(page)).toHaveCount(1)
  expect(await authenticator.uses()).toBe(0)
  await run.passes({ 'back-to-start': 'yes' })
})

test('R-ACCESS-UNTRUSTED: refuses a verifier that is not trusted', async ({ page }) => {
  await receive(page, 'I-EAA-NOTX')
  const run = await startRun('R-ACCESS-UNTRUSTED')
  await openLink(page, (await run.nextStep()).uri)
  await expect(sheet(page, 'Paste a link').getByRole('alert')).toContainText('The verifier is not trusted')
  await expect(sheet(page, 'Share your data?')).toHaveCount(0)
  await run.passes({ refused: 'yes', 'no-data': 'no' })
})

test('P-REVOKED: shows that a credential was revoked', async ({ page }) => {
  const run = await startRun('P-REVOKED')
  await add(page, await run.nextStep())
  const { uri } = await run.nextStep()
  await run.press('revoke')
  await credentials(page).click()
  const details = page.getByRole('dialog')
  await details.getByText('Technical details').click()
  await details.getByRole('button', { name: 'Check the status now' }).click()
  await expect(details.getByText('The issuer revoked this credential.')).toBeVisible()
  await details.getByRole('button', { name: 'Close' }).click()
  await expect(credentials(page).getByText('Revoked')).toBeVisible()

  await openLink(page, uri)
  const asked = sheet(page, 'Share your data?')
  await expect(asked.getByText('The issuer revoked this credential.')).toBeVisible()
  await asked.getByRole('button', { name: 'Share' }).click()
  const shared = sheet(page, 'Shared')
  const refused = asked.getByRole('alert')
  await expect(shared.or(refused)).toBeVisible()
  // Nothing is wrong with the wallet then. Only what it shows after a refusal is not checked
  test.skip(await shared.isVisible(), 'The verifier still had the status list from before')
  await expect(refused).toContainText('The verifier rejected the response')
  await run.passes({ 'revoked-shown': 'yes', informed: 'yes' })
})
