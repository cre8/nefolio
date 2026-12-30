import { createWallet, credentials, expect, openLink, openTab, receive, request, sheet, test } from './wallet.ts'

test.beforeEach(async ({ page, authenticator: _ }) => createWallet(page))

for (const { format, options } of [
  { format: 'SD-JWT VC', options: '' },
  { format: 'mdoc', options: 'format=mdoc' },
]) {
  test(`shares the claims of an ${format} that were shown`, async ({ page, authenticator }) => {
    await receive(page, options)
    await openLink(page, await request(options))

    const asked = sheet(page, 'Share your data?')
    await expect(asked.getByText('Registered Verifier')).toBeVisible()
    await expect(asked.getByText('Trusted.')).toBeVisible()
    await expect(asked.getByText('Only this will be shared:')).toBeVisible()
    // Only what was asked for, so not the family name
    await expect(asked.getByRole('definition')).toHaveText(['Erika', '12 August 1984'])
    expect(await authenticator.uses()).toBe(0)
    await asked.getByRole('button', { name: 'Share' }).click()

    const shared = sheet(page, 'Shared')
    await expect(shared.getByRole('status')).toHaveText('Registered Verifier received your data.')
    expect(await authenticator.uses()).toBe(1)
    await shared.getByRole('button', { name: 'Done' }).click()

    await openTab(page, 'Activity')
    const entries = page.getByRole('main').getByRole('listitem')
    await expect(entries).toHaveCount(2)
    await expect(entries.nth(0)).toContainText('Shared')
    await expect(entries.nth(1)).toContainText('Added')
    await entries.nth(0).getByRole('button').click()
    const entry = sheet(page, 'Shared')
    await expect(entry.getByText('Registered Verifier')).toBeVisible()
    await expect(entry.getByText('Shared data')).toBeVisible()
    // Which data, but not the values
    await expect(entry.getByRole('listitem')).toHaveCount(2)
    await expect(entry.getByText('Erika')).toHaveCount(0)
  })
}

test('shares nothing without the passkey', async ({ page, authenticator }) => {
  await receive(page)
  await openLink(page, await request())
  const asked = sheet(page, 'Share your data?')

  await authenticator.setVerifies(false)
  await asked.getByRole('button', { name: 'Share' }).click()
  await expect(asked.getByRole('alert')).toContainText('Nothing was shared')

  // The request is still open, for when it was a mistake
  await authenticator.setVerifies(true)
  await asked.getByRole('button', { name: 'Share' }).click()
  await expect(sheet(page, 'Shared')).toBeVisible()
})

test('shares the credential that the user chooses', async ({ page }) => {
  await receive(page)
  await receive(page)
  await expect(credentials(page)).toHaveCount(2)

  await openLink(page, await request())
  const asked = sheet(page, 'Share your data?')
  const choice = asked.getByRole('combobox', { name: 'Credential to use' })
  await expect(choice.getByRole('option')).toHaveText(['Test PID (1)', 'Test PID (2)'])
  // The newest is the first one here, and the last of the cards
  await choice.selectOption('Test PID (2)')
  await asked.getByRole('button', { name: 'Share' }).click()
  await sheet(page, 'Shared').getByRole('button', { name: 'Done' }).click()

  const details = sheet(page, 'Test PID')
  // Only the top of it can be seen, as the next card covers the rest
  await credentials(page)
    .first()
    .click({ position: { x: 20, y: 20 } })
  await expect(details.getByRole('listitem')).toContainText('Registered Verifier')
  await details.getByRole('button', { name: 'Close' }).click()
  await credentials(page).last().click()
  await expect(details.getByText('No uses in your activity yet.')).toBeVisible()
})

test('declines a request', async ({ page, authenticator }) => {
  await receive(page)
  await openLink(page, await request())
  await sheet(page, 'Share your data?').getByRole('button', { name: 'Decline' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(await authenticator.uses()).toBe(0)

  await openTab(page, 'Activity')
  await page.getByRole('main').getByRole('listitem').filter({ hasText: 'Request declined' }).getByRole('button').click()
  await expect(sheet(page, 'Request declined').getByText('Asked for, but not shared')).toBeVisible()
})

test('says what is wrong with a broken request', async ({ page }) => {
  const paste = sheet(page, 'Paste a link')

  await openLink(page, 'openid4vp://?client_id=nobody')
  await expect(paste.getByRole('alert')).toContainText('The presentation request is not valid')

  // The user can correct it
  await paste.getByRole('textbox').fill(await request())
  await paste.getByRole('button', { name: 'Open link' }).click()
  await expect(page.getByText("You don't have a matching credential")).toBeVisible()
})
