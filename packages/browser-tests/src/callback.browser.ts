import { createWallet, expect, offer, openLink, sheet, test } from './wallet.ts'

// Android only opens `/callback` in the app for the server that the app was built for. On others it opens here
test.use({
  userAgent: 'Mozilla/5.0 (Linux; Android 16; Pixel 10a) AppleWebKit/537.36 Chrome/149.0 Mobile Safari/537.36',
})

test('leads back to the app from an issuer, without using the code', async ({ page }) => {
  const used: string[] = []
  page.on('request', (request) => request.url().includes('authorization-responses') && used.push(request.url()))
  await page.goto('/callback?code=a%2Bb&state=c')
  await expect(page.getByRole('link', { name: 'Continue in the app' })).toHaveAttribute(
    'href',
    'nefolio://callback?code=a%2Bb&state=c'
  )
  expect(used).toEqual([])

  await page.getByRole('button', { name: 'Continue in this browser' }).click()
  await expect(page.getByRole('button', { name: 'I already have a wallet' })).toBeVisible()
})

test('does not ask when the user left from this browser', async ({ page, authenticator: _ }) => {
  await createWallet(page)
  await openLink(page, await offer('signin'))
  await sheet(page, 'Add to your wallet?').getByRole('button', { name: 'Continue' }).click()
  await page.getByRole('button', { name: 'Sign in as Erika' }).click()
  await expect(sheet(page, 'Added')).toBeVisible()
})
