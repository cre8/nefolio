import { createWallet, credentials, expect, openTab, receive, test } from './wallet.ts'

test('creates a wallet, and signs in to it again', async ({ page, authenticator }) => {
  await createWallet(page, 'Wallet of Erika')
  await expect(page.getByText('No credentials yet')).toBeVisible()
  await receive(page)

  await openTab(page, 'Settings')
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Create with a passkey' })).toBeVisible()
  // Also after a reload, so the session is gone and not only what is on the screen
  await page.reload()
  await page.getByRole('button', { name: 'I already have a wallet' }).click()

  await expect(page.getByRole('heading', { name: 'Wallet of Erika' })).toBeVisible()
  await expect(credentials(page)).toHaveCount(1)
  expect(await authenticator.uses()).toBe(1)
})

test('does not sign in without a passkey', async ({ page, authenticator }) => {
  await createWallet(page)
  await openTab(page, 'Settings')
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()

  await authenticator.setVerifies(false)
  await page.getByRole('button', { name: 'I already have a wallet' }).click()
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Create with a passkey' })).toBeVisible()
})

test('only offers to open a wallet when the server accepts no new ones', async ({ page, authenticator: _ }) => {
  await createWallet(page, 'Wallet of Erika')
  await page.route('**/api/sign-up', (route) => route.fulfill({ json: { allowed: false } }))
  await openTab(page, 'Settings')
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await expect(page.getByText("This server doesn't accept new wallets")).toBeVisible()
  await expect(page.getByRole('button', { name: 'Create with a passkey' })).toHaveCount(0)

  await page.getByRole('button', { name: 'I already have a wallet' }).click()
  await expect(page.getByRole('heading', { name: 'Wallet of Erika' })).toBeVisible()
})
