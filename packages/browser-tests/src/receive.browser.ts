import { createWallet, credentials, expect, offer, openLink, openTab, receive, request, sheet, test } from './wallet.ts'

test.beforeEach(async ({ page, authenticator: _ }) => createWallet(page))

for (const { format, options, name } of [
  { format: 'SD-JWT VC', options: '', name: 'Test PID' },
  { format: 'mdoc', options: 'format=mdoc', name: 'Test PID (mdoc)' },
]) {
  test(`receives an ${format}`, async ({ page }) => {
    await openLink(page, await offer(options))
    const offered = sheet(page, 'Add to your wallet?')
    await expect(offered.getByText('Offered by')).toBeVisible()
    await expect(offered.getByText('Trusted.')).toBeVisible()
    await offered.getByRole('button', { name: 'Add', exact: true }).click()

    const added = sheet(page, 'Added')
    await expect(added.getByRole('status')).toHaveText(`${name} is now in your wallet.`)
    await expect(added.getByRole('definition').filter({ hasText: 'Mustermann' })).toBeVisible()
    await added.getByRole('button', { name: 'Done' }).click()
    await expect(credentials(page, `${name}, ${format}`)).toBeVisible()
  })
}

test('asks for a transaction code, again when it was wrong', async ({ page }) => {
  await openLink(page, await offer('tx_code=1234'))
  const offered = sheet(page, 'Add to your wallet?')
  const code = offered.getByRole('textbox')
  const add = offered.getByRole('button', { name: 'Add', exact: true })

  await code.fill('9999')
  await add.click()
  await expect(offered.getByRole('alert')).toContainText('did not accept the code')

  await code.fill('1234')
  await add.click()
  await expect(sheet(page, 'Added')).toBeVisible()
})

test('receives a credential after signing in at the issuer', async ({ page }) => {
  await openLink(page, await offer('signin'))
  const offered = sheet(page, 'Add to your wallet?')
  await expect(offered.getByText('You will sign in at the issuer')).toBeVisible()
  await offered.getByRole('button', { name: 'Continue' }).click()

  await page.getByRole('button', { name: 'Sign in as Erika' }).click()
  await sheet(page, 'Added').getByRole('button', { name: 'Done' }).click()
  await expect(credentials(page, 'Test PID, SD-JWT VC')).toBeVisible()
  // The code of the issuer is not kept in the address
  await expect(page).toHaveURL('/')
})

test('receives nothing when the user cancels at the issuer', async ({ page }) => {
  await openLink(page, await offer('signin'))
  await sheet(page, 'Add to your wallet?').getByRole('button', { name: 'Continue' }).click()
  await page.getByRole('button', { name: 'Cancel' }).click()

  const failed = sheet(page, 'Not added')
  await expect(failed.getByRole('alert')).toContainText('The user cancelled')
  await failed.getByRole('button', { name: 'Close' }).click()
  await expect(page.getByText('No credentials yet')).toBeVisible()
})

test('declines an offer', async ({ page }) => {
  await openLink(page, await offer())
  await sheet(page, 'Add to your wallet?').getByRole('button', { name: 'Decline' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByText('No credentials yet')).toBeVisible()

  await openTab(page, 'Activity')
  await expect(page.getByRole('main').getByRole('listitem')).toContainText('Offer declined')
})

test('deletes a credential, which can then not be shared', async ({ page }) => {
  await receive(page)
  await credentials(page, 'Test PID, SD-JWT VC').click()
  const details = sheet(page, 'Test PID')
  await details.getByRole('button', { name: 'Delete credential' }).click()
  await details.getByRole('button', { name: 'Keep' }).click()
  await details.getByRole('button', { name: 'Delete credential' }).click()
  await details.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(page.getByText('No credentials yet')).toBeVisible()

  await openLink(page, await request())
  const asked = page.getByRole('dialog')
  await expect(asked.getByText("You don't have a matching credential")).toBeVisible()
  await expect(asked.getByRole('button', { name: 'Decline' })).toBeVisible()
  await expect(asked.getByRole('button', { name: 'Share' })).toHaveCount(0)
})

test('says next to the button why the status could not be checked', async ({ page }) => {
  await receive(page)
  await page.route('**/api/credentials/*/status/check', (route) =>
    route.fulfill({ status: 429, json: { error: 'too_many_requests', message: 'Too many requests. Try again in 9 s' } })
  )
  await credentials(page, 'Test PID, SD-JWT VC').click()
  const details = sheet(page, 'Test PID')
  await details.getByText('Technical details').click()
  await details.getByRole('button', { name: 'Check the status now' }).click()
  await expect(details.getByRole('alert')).toHaveText('Too many requests. Try again in 9 s')
  await expect(details.getByRole('alert')).toBeInViewport()
})

test('says when it checked the status, also when nothing changed', async ({ page }) => {
  await receive(page)
  await credentials(page, 'Test PID, SD-JWT VC').click()
  const details = sheet(page, 'Test PID')
  await details.getByText('Technical details').click()
  await details.getByRole('button', { name: 'Check the status now' }).click()
  await expect(details.getByRole('status')).toHaveText(/^Valid, checked at \d\d:\d\d:\d\d$/)
})

test('does not say that nothing happened while the activity loads', async ({ page }) => {
  await openTab(page, 'Activity')
  await expect(page.getByText('Nothing yet')).toBeVisible()
  await openTab(page, 'Overview')
  let answer = () => {}
  const waiting = new Promise<void>((resolve) => {
    answer = resolve
  })
  await page.route('**/api/history', async (route) => {
    await waiting
    await route.continue()
  })
  await receive(page)
  await openTab(page, 'Activity')
  await expect(page.getByText('Nothing yet')).toHaveCount(0)
  answer()
  await expect(page.getByRole('main').getByRole('listitem')).toHaveCount(1)
})
