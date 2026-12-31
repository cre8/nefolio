import type { Page } from '@playwright/test'
import { createWallet, expect, offer, openTab, sheet, test } from './wallet.ts'

/**
 * Answers the wallet as `wallet.js` and `background.js` of the extension do, also those of the releases: only to `ready`, and
 * with the request only once.
 */
async function openByExtension(page: Page, url: string) {
  let delivered = false
  await page.exposeFunction('ready', () => {
    const request = delivered ? undefined : { type: 'link', url }
    delivered = true
    return { attached: true, request }
  })
  await page.addInitScript(() => {
    const { ready } = window as unknown as { ready: () => Promise<object> }
    window.addEventListener('message', async ({ source, data }) => {
      if (source !== window || data?.to !== 'nefolio-extension' || data.type !== 'ready') return
      window.postMessage({ to: 'nefolio', ...(await ready()) }, window.location.origin)
    })
  })
}

const signOut = async (page: Page) => {
  await openTab(page, 'Settings')
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await expect(page.getByRole('button', { name: 'I already have a wallet' })).toBeVisible()
}

test('keeps the request of a website until the user signed in', async ({ page, authenticator: _ }) => {
  await createWallet(page)
  await signOut(page)
  await openByExtension(page, await offer())
  await page.goto('/')
  await expect(page.getByText('change the address in the browser extension')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Use another server' })).toHaveCount(0)

  // The extension doesn't give the request again
  await page.reload()
  await expect(page.getByText('change the address in the browser extension')).toBeVisible()
  await page.getByRole('button', { name: 'I already have a wallet' }).click()
  const asked = sheet(page, 'Add to your wallet?')
  await expect(asked).toBeVisible()

  // Only once, also for the wallet
  await page.reload()
  await expect(page.getByRole('heading', { name: 'My test wallet' })).toBeVisible()
  await expect(asked).toHaveCount(0)
})

test('opens the request of a website at once when the user is signed in', async ({ page, authenticator: _ }) => {
  await createWallet(page)
  await openByExtension(page, await offer())
  await page.goto('/')
  await expect(sheet(page, 'Add to your wallet?')).toBeVisible()
})
