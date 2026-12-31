import type { Page } from '@playwright/test'
import { createWallet, credentials, expect, offer, openLink, openTab, receive, request, sheet, test } from './wallet.ts'

test.beforeEach(async ({ page, authenticator: _ }) => createWallet(page))

async function pick(page: Page, title: string, mistake: string) {
  const asked = sheet(page, title)
  const choice = asked.getByRole('combobox', { name: 'What to do wrong' })
  // Closed, and nothing is picked
  await expect(choice).toBeHidden()
  await expect(asked.getByText('With a mistake')).toHaveCount(0)
  await asked.getByText('Test a mistake').click()
  await expect(choice).toHaveValue('')
  await choice.selectOption(mistake)
  await expect(asked.getByText(`With a mistake: ${mistake}.`)).toBeVisible()
  return asked
}

test('shows that a verifier refuses a mistake, and does the next request right', async ({ page, authenticator }) => {
  await receive(page)
  await openLink(page, await request())
  const asked = await pick(page, 'Share your data?', 'Wrong nonce')
  await asked.getByRole('button', { name: 'Share' }).click()
  // The end of the request, as the verifier takes no other answer
  const refused = sheet(page, 'Mistake refused')
  await expect(refused.getByRole('status')).toContainText('The mistake was refused, as it should be')
  await expect(refused.getByText('You tested: Wrong nonce.')).toBeVisible()
  await expect(refused.getByRole('alert')).toHaveCount(0)
  await expect(refused.getByRole('button', { name: /Share|Decline/ })).toHaveCount(0)
  expect(await authenticator.uses()).toBe(1)

  await refused.getByRole('button', { name: 'Protocol log' }).click()
  const log = sheet(page, 'Protocol log')
  await expect(log.getByText('You tested: Wrong nonce.')).toHaveCount(1)
  await log.getByRole('button', { name: 'Close' }).click()
  // The keyboard goes on where it was
  await expect(refused.getByRole('button', { name: 'Protocol log' })).toBeFocused()
  await refused.getByRole('button', { name: 'Done' }).click()

  await openLink(page, await request())
  const next = sheet(page, 'Share your data?')
  await expect(next.getByText('With a mistake')).toHaveCount(0)
  await next.getByRole('button', { name: 'Share' }).click()
  await expect(sheet(page, 'Shared').getByRole('status')).toHaveText('Registered Verifier received your data.')
  await sheet(page, 'Shared').getByRole('button', { name: 'Done' }).click()

  await openTab(page, 'Activity')
  const entries = page.getByRole('main').getByRole('listitem')
  // Added, the mistake and the right one
  await expect(entries).toHaveCount(3)
  await expect(entries.filter({ hasText: 'Mistake refused: Wrong nonce' })).toHaveCount(1)
  await entries.filter({ hasText: 'Mistake' }).getByRole('button').click()
  await expect(sheet(page, 'Not accepted').getByText('The mistake was refused, as it should be')).toBeVisible()
})

test('shows it as a finding when a verifier accepts a mistake', async ({ page }) => {
  await receive(page, 'format=mdoc')
  await openLink(page, await request('format=mdoc&careless'))
  const asked = await pick(page, 'Share your data?', 'Wrong session transcript')
  await asked.getByRole('button', { name: 'Share' }).click()
  const shared = sheet(page, 'Shared')
  await expect(shared.getByText('The mistake was accepted')).toBeVisible()
  await expect(shared.getByText('Registered Verifier should have refused it.')).toBeVisible()
  await shared.getByRole('button', { name: 'Done' }).click()
  await openTab(page, 'Activity')
  await expect(page.getByText('Mistake accepted: Wrong session transcript')).toBeVisible()
})

test('receives nothing with a mistake that the issuer refuses', async ({ page }) => {
  await openLink(page, await offer())
  const asked = await pick(page, 'Add to your wallet?', 'Old proof')
  await asked.getByRole('button', { name: 'Add', exact: true }).click()
  const refused = sheet(page, 'Mistake refused')
  await expect(refused.getByText('The mistake was refused, as it should be')).toBeVisible()
  await refused.getByRole('button', { name: 'Done' }).click()
  await expect(credentials(page)).toHaveCount(0)
})

test('the buttons can be reached with a mistake on a phone that is held sideways', async ({ page }) => {
  await receive(page)
  await openLink(page, await request())
  const asked = await pick(page, 'Share your data?', 'Wrong nonce')
  for (const size of [
    { width: 320, height: 568 },
    { width: 812, height: 375 },
  ]) {
    await page.setViewportSize(size)
    for (const name of ['Decline', 'Share']) {
      const button = asked.getByRole('button', { name })
      await button.scrollIntoViewIfNeeded()
      await expect(button).toBeInViewport({ ratio: 1 })
    }
  }
})
