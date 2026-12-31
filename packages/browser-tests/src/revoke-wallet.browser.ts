import type { Page } from '@playwright/test'
import { createWallet, credentials, expect, offer, openLink, openTab, receive, request, sheet, test } from './wallet.ts'

const notice = (page: Page) => page.getByRole('region', { name: 'This wallet is revoked' })
const revokeButton = (page: Page) => page.getByRole('button', { name: 'Revoke wallet' })
const addButton = (page: Page) => page.getByRole('button', { name: 'Add a credential' })

async function revoke(page: Page) {
  await openTab(page, 'Settings')
  await revokeButton(page).click()
  await sheet(page, 'Revoke this wallet?').getByRole('button', { name: 'Confirm and revoke' }).click()
  const revoked = sheet(page, 'Wallet revoked')
  await expect(revoked.getByRole('status')).toContainText(/Revoked on \d+ \w+ \d{4} at \d\d:\d\d/)
  await revoked.getByRole('button', { name: 'Done' }).click()
}

test('revokes the wallet, and then the issuer revokes the credential', async ({ page, authenticator }) => {
  await createWallet(page)
  await receive(page, 'attested')
  const card = credentials(page, /, SD-JWT VC$/)
  const details = page.getByRole('dialog')
  await card.click()
  await expect(details.getByRole('button', { name: 'Renew' })).toBeVisible()
  await details.getByText('Technical details').click()
  await details.getByRole('button', { name: 'Check the status now' }).click()
  await expect(details.getByRole('status')).toContainText('Valid, checked at')
  await details.getByRole('button', { name: 'Close' }).click()

  await revoke(page)
  expect(await authenticator.uses()).toBe(1)
  await expect(page.getByRole('main').getByText(/^Revoked on /)).toBeVisible()
  await expect(revokeButton(page)).toHaveCount(0)

  // Also after a reload, so it is from the server
  await page.reload()
  await expect(notice(page)).toContainText("can't receive or renew credentials")
  await expect(addButton(page)).toHaveCount(0)

  // The test issuer looks at the wallets when someone asks for its list
  await card.click()
  await expect(details.getByRole('button', { name: 'Delete credential' })).toBeVisible()
  await expect(details.getByRole('button', { name: 'Renew' })).toHaveCount(0)
  await details.getByText('Technical details').click()
  await details.getByRole('button', { name: 'Check the status now' }).click()
  await expect(details.getByRole('status')).toContainText('Revoked, checked at')
  await expect(details.getByText('The issuer revoked this credential.')).toBeVisible()
  await details.getByRole('button', { name: 'Close' }).click()
  await expect(card).toContainText('Revoked')

  // It can still be shared, to see what a verifier does with it
  await openLink(page, await request())
  const asked = sheet(page, 'Share your data?')
  await expect(asked.getByText('The issuer revoked this credential.')).toBeVisible()
  await expect(asked.getByRole('button', { name: 'Share' })).toBeEnabled()
  await asked.getByRole('button', { name: 'Decline' }).click()
  await openLink(page, await offer())
  await expect(sheet(page, 'Paste a link').getByRole('alert')).toContainText('You revoked this wallet')
})

test('revokes nothing without the passkey, and goes back with the keyboard', async ({ page, authenticator }) => {
  await createWallet(page)
  await openTab(page, 'Settings')
  await authenticator.setVerifies(false)
  await revokeButton(page).press('Enter')
  const asked = sheet(page, 'Revoke this wallet?')
  await expect(asked.getByText("You can't undo this")).toBeVisible()
  await asked.getByRole('button', { name: 'Confirm and revoke' }).press('Enter')
  await expect(asked.getByRole('alert')).toContainText('Nothing was changed')
  await page.keyboard.press('Escape')
  await expect(asked).toHaveCount(0)
  await expect(revokeButton(page)).toBeFocused()
  await openTab(page, 'Overview')
  await expect(addButton(page)).toBeVisible()
  await expect(notice(page)).toHaveCount(0)
})

test('says before deleting that this does not revoke, until it is revoked', async ({ page, authenticator: _ }) => {
  await createWallet(page)
  await openTab(page, 'Settings')
  const remove = page.getByRole('button', { name: 'Delete wallet' })
  const asked = sheet(page, 'Delete this wallet?')
  await remove.click()
  await expect(asked.getByText('Deleting does not revoke the wallet')).toBeVisible()
  await asked.getByRole('button', { name: 'Close' }).click()

  await revoke(page)
  await remove.click()
  await expect(asked.getByText('Nobody can bring them back')).toBeVisible()
  await expect(asked.getByText('Deleting does not revoke the wallet')).toHaveCount(0)
  await asked.getByRole('button', { name: 'Confirm and delete everything' }).click()
  await expect(page.getByRole('status')).toContainText('Your wallet was deleted')

  await createWallet(page, 'Another wallet')
  await expect(addButton(page)).toBeVisible()
  await expect(notice(page)).toHaveCount(0)
})

test('does not ask any more for a credential that is not ready', async ({ page, authenticator: _ }) => {
  await createWallet(page)
  await openLink(page, await offer('deferred=600'))
  await sheet(page, 'Add to your wallet?').getByRole('button', { name: 'Add', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Done' }).click()
  await revoke(page)
  await openTab(page, 'Overview')
  const waiting = page.getByRole('region', { name: 'Not ready yet' })
  await expect(waiting).toContainText('it does not ask for it any more')
  await waiting.getByRole('button', { name: 'Cancel' }).click()
  await waiting.getByRole('button', { name: 'Stop waiting' }).click()
  await expect(waiting).toHaveCount(0)
  await expect(page.getByText("This wallet is revoked, so it can't receive any.")).toBeVisible()
})

test('another tab notices that the wallet was revoked', async ({ page, authenticator: _, context }) => {
  await createWallet(page)
  const other = await context.newPage()
  await other.goto('/')
  await expect(addButton(other)).toBeVisible()
  await revoke(page)
  await openLink(other, await offer())
  const paste = sheet(other, 'Paste a link')
  await expect(paste.getByRole('alert')).toContainText('You revoked this wallet')
  await paste.getByRole('button', { name: 'Close' }).click()
  await expect(notice(other)).toBeVisible()
  await expect(addButton(other)).toHaveCount(0)
})

test('the next wallet in the same tab is not shown as revoked', async ({ page, authenticator: _ }) => {
  await createWallet(page)
  await revoke(page)
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  // Until these are there, nothing is known about the next one
  let answer = () => {}
  const waiting = new Promise<void>((resolve) => {
    answer = resolve
  })
  await page.route('**/api/settings', async (route) => {
    await waiting
    await route.continue()
  })
  // Not with `createWallet`, as that loads the page again
  await page.getByLabel('Name of the wallet').fill('Another wallet')
  await page.getByRole('button', { name: 'Create with a passkey' }).click()
  await expect(page.getByRole('heading', { name: 'Another wallet' })).toBeVisible()
  await expect(addButton(page)).toBeVisible()
  await expect(notice(page)).toHaveCount(0)
  answer()
})

test('does not say to start again when it was revoked during a sign-in at the issuer', async ({
  page,
  authenticator: _,
  context,
}) => {
  await createWallet(page)
  const other = await context.newPage()
  await other.goto('/')
  await openLink(other, await offer('signin'))
  await sheet(other, 'Add to your wallet?').getByRole('button', { name: 'Continue' }).click()
  await expect(other.getByRole('button', { name: 'Sign in as Erika' })).toBeVisible()
  await revoke(page)
  await other.getByRole('button', { name: 'Sign in as Erika' }).click()
  const failed = sheet(other, 'Not added')
  await expect(failed.getByRole('alert')).toContainText('You revoked this wallet')
  await expect(failed.getByText('Start again')).toHaveCount(0)
  await failed.getByRole('button', { name: 'Close' }).click()
  await expect(notice(other)).toBeVisible()
})

test('shows that it is revoked when only the answer got lost, and where to go on', async ({
  page,
  authenticator: _,
}) => {
  await createWallet(page)
  await openTab(page, 'Settings')
  await page.route('**/api/wallet/revoke', async (route) => {
    await route.fetch()
    await route.abort()
  })
  await revokeButton(page).press('Enter')
  await sheet(page, 'Revoke this wallet?').getByRole('button', { name: 'Confirm and revoke' }).press('Enter')
  const revoked = sheet(page, 'Wallet revoked')
  await expect(revoked.getByRole('status')).toContainText('Revoked on')
  await revoked.getByRole('button', { name: 'Done' }).press('Enter')
  await expect(revoked).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'This wallet is revoked' })).toBeFocused()
})

test('stays open while it is sent, also with Escape twice', async ({ page, authenticator: _ }) => {
  await createWallet(page)
  await openTab(page, 'Settings')
  let fail = () => {}
  const waiting = new Promise<void>((resolve) => {
    fail = resolve
  })
  await page.route('**/api/wallet/revoke', async (route) => {
    await waiting
    await route.abort()
  })
  await revokeButton(page).click()
  const asked = sheet(page, 'Revoke this wallet?')
  const sent = page.waitForRequest('**/api/wallet/revoke')
  await asked.getByRole('button', { name: 'Confirm and revoke' }).click()
  await sent
  await Promise.all([page.keyboard.press('Escape'), page.keyboard.press('Escape')])
  fail()
  await expect(asked.getByRole('alert')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(asked).toHaveCount(0)
  await expect(revokeButton(page)).toBeFocused()
})

for (const width of [320, 375]) {
  test(`fits on a phone that is ${width} pixels wide`, async ({ page, authenticator: _ }) => {
    await page.setViewportSize({ width, height: 640 })
    const fits = async () =>
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
    await createWallet(page)
    await openTab(page, 'Settings')
    await fits()
    await revokeButton(page).click()
    const confirm = sheet(page, 'Revoke this wallet?').getByRole('button', { name: 'Confirm and revoke' })
    await confirm.scrollIntoViewIfNeeded()
    await expect(confirm).toBeInViewport({ ratio: 1 })
    await page.keyboard.press('Escape')
    await revoke(page)
    await fits()
    await openTab(page, 'Overview')
    await expect(notice(page)).toBeInViewport({ ratio: 1 })
    await fits()
  })
}

test('warns when there is no new wallet to go on with', async ({ page, authenticator: _ }) => {
  await createWallet(page)
  await openTab(page, 'Settings')
  await revokeButton(page).click()
  const asked = sheet(page, 'Revoke this wallet?')
  await expect(asked.getByRole('button', { name: 'Confirm and revoke' })).toBeEnabled()
  await expect(asked.getByText("doesn't accept new wallets")).toHaveCount(0)
  await asked.getByRole('button', { name: 'Close' }).click()

  await page.route('**/api/sign-up', (route) => route.fulfill({ json: { allowed: false } }))
  await openTab(page, 'Overview')
  await openTab(page, 'Settings')
  await revokeButton(page).click()
  await expect(asked.getByText("This server doesn't accept new wallets")).toBeVisible()
  await expect(asked.getByRole('button', { name: 'Confirm and revoke' })).toBeEnabled()
})
