import { createWallet, credentials, expect, openTab, receive, sheet, test } from './wallet.ts'

test('deletes the wallet with the passkey, and says what stays', async ({ page, authenticator }) => {
  await createWallet(page, 'Wallet of Erika')
  await receive(page)
  await openTab(page, 'Settings')
  await page.getByRole('button', { name: 'Delete wallet' }).click()
  const asked = sheet(page, 'Delete this wallet?')
  await expect(asked.getByText('Nobody can bring them back')).toBeVisible()
  await expect(asked.getByText('The passkey itself is kept by your device or password manager')).toBeVisible()
  await asked.getByRole('button', { name: 'Confirm and delete everything' }).click()

  await expect(page.getByRole('button', { name: 'Create with a passkey' })).toBeVisible()
  await expect(page.getByRole('status')).toContainText('Your wallet was deleted')
  expect(await authenticator.uses()).toBe(1)
  await page.reload()
  await expect(page.getByRole('button', { name: 'Create with a passkey' })).toBeVisible()
  // Chrome removes the passkey, as the wallet says that it is unknown
  await expect.poll(authenticator.count).toBe(0)

  // Nothing of the old wallet shows up in a new one
  await createWallet(page, 'Another wallet')
  await expect(page.getByText('No credentials yet')).toBeVisible()
  await expect(credentials(page)).toHaveCount(0)
})

test('keeps the wallet without the passkey', async ({ page, authenticator }) => {
  await createWallet(page)
  await receive(page)
  await openTab(page, 'Settings')
  await authenticator.setVerifies(false)
  await page.getByRole('button', { name: 'Delete wallet' }).click()
  const asked = sheet(page, 'Delete this wallet?')
  await asked.getByRole('button', { name: 'Confirm and delete everything' }).click()
  await expect(asked.getByRole('alert')).toContainText('Nothing was changed')
  await asked.getByRole('button', { name: 'Close' }).click()
  await openTab(page, 'Overview')
  await expect(credentials(page)).toHaveCount(1)
})

test('does not claim that a wallet was deleted when the browser was only signed out', async ({
  page,
  authenticator,
  context,
}) => {
  await createWallet(page, 'Wallet of Erika')
  await openTab(page, 'Settings')
  await page.getByRole('button', { name: 'Delete wallet' }).click()
  const session = await context.cookies()
  await context.clearCookies()
  await sheet(page, 'Delete this wallet?').getByRole('button', { name: 'Confirm and delete everything' }).click()
  const signedOut = sheet(page, 'You are signed out')
  await expect(signedOut.getByText('nothing was deleted now')).toBeVisible()
  expect(await authenticator.uses()).toBe(0)
  expect(await authenticator.count()).toBe(1)
  await signedOut.getByRole('button', { name: 'Go to the start page' }).click()
  await expect(page.getByRole('button', { name: 'Create with a passkey' })).toBeVisible()
  await expect(page.getByText('Your wallet was deleted')).toHaveCount(0)

  await context.addCookies(session)
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Wallet of Erika' })).toBeVisible()
})

test('another tab notices that the wallet was deleted', async ({ page, authenticator: _, context }) => {
  await createWallet(page)
  const other = await context.newPage()
  await other.goto('/')
  await openTab(other, 'Settings')
  await openTab(page, 'Settings')
  await page.getByRole('button', { name: 'Delete wallet' }).click()
  await sheet(page, 'Delete this wallet?').getByRole('button', { name: 'Confirm and delete everything' }).click()
  await expect(page.getByRole('button', { name: 'Create with a passkey' })).toBeVisible()

  // Whether it is signed out by itself or when it tries something, it ends at the start page
  const start = other.getByRole('button', { name: 'Create with a passkey' })
  const remove = other.getByRole('button', { name: 'Delete wallet' })
  await expect(start.or(remove)).toBeVisible()
  if (await remove.isVisible()) {
    await remove.click()
    await sheet(other, 'Delete this wallet?').getByRole('button', { name: 'Confirm and delete everything' }).click()
    await sheet(other, 'You are signed out').getByRole('button', { name: 'Go to the start page' }).click()
  }
  await expect(start).toBeVisible()
})
