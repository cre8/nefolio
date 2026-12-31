import { createWallet, credentials, expect, openTab, receive, sheet, test } from './wallet.ts'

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

test('opens the website of another server', async ({ page }) => {
  await page.route('https://wallet.example/', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<h1>Another wallet</h1>' })
  )
  await page.goto('/')
  await page.getByRole('button', { name: 'Use another server' }).click()
  const choose = sheet(page, 'Use another server')
  await choose.getByLabel('Address of the server').fill('http://wallet.example')
  await choose.getByRole('button', { name: 'Open this server' }).click()
  await expect(choose.getByRole('alert')).toContainText('needs https')

  // Chrome would open https://wallet%20example
  await choose.getByLabel('Address of the server').fill('wallet example')
  await choose.getByRole('button', { name: 'Open this server' }).click()
  await expect(choose.getByRole('alert')).toContainText('not the address')

  await choose.getByLabel('Address of the server').fill('wallet.example')
  await choose.getByLabel('Address of the server').press('Enter')
  await expect(page.getByRole('heading', { name: 'Another wallet' })).toBeVisible()
  expect(page.url()).toBe('https://wallet.example/')
})
