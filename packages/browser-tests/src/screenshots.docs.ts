import type { BrowserContext, Page } from '@playwright/test'
import { createWallet, expect, offer, openLink, openTab, receive, request, sheet, test } from './wallet.ts'

const IMAGES = new URL('../../../docs/images/', import.meta.url).pathname

/** Puts the screens next to each other in one picture, as GitHub would show each of them over the whole width. */
async function save(context: BrowserContext, name: string, screens: Buffer[]) {
  const page = await context.newPage()
  const images = screens.map((screen) => `<img src="data:image/png;base64,${screen.toString('base64')}">`)
  await page.setViewportSize({ width: 1280, height: 860 })
  await page.setContent(`
    <style>
      body { margin: 0; width: max-content; display: flex; gap: 32px; padding: 24px; background: #dadde6 }
      img { width: 360px; border-radius: 28px }
    </style>
    ${images.join('')}`)
  await page.locator('body').screenshot({ path: `${IMAGES}${name}.png`, scale: 'css' })
  await page.close()
}

async function screen(page: Page) {
  // Until the images of the cards are there
  await page.waitForLoadState('networkidle')
  return page.screenshot({ animations: 'disabled' })
}

test.beforeEach(async ({ page, authenticator: _ }) => createWallet(page))

test('receive', async ({ page, context }) => {
  await openLink(page, await offer())
  const offered = sheet(page, 'Add to your wallet?')
  await expect(offered.getByText('Trusted.')).toBeVisible()
  const screens = [await screen(page)]
  await offered.getByRole('button', { name: 'Add', exact: true }).click()
  await expect(sheet(page, 'Added').getByRole('status')).toBeVisible()
  screens.push(await screen(page))
  await sheet(page, 'Added').getByRole('button', { name: 'Done' }).click()
  await receive(page, 'card')
  screens.push(await screen(page))
  await save(context, 'receive', screens)
})

test('share', async ({ page, context }) => {
  await receive(page)
  await openLink(page, await request())
  const asked = sheet(page, 'Share your data?')
  await expect(asked.getByText('Trusted.')).toBeVisible()
  const screens = [await screen(page)]
  await asked.getByRole('button', { name: 'Share' }).click()
  await expect(sheet(page, 'Shared').getByRole('status')).toBeVisible()
  screens.push(await screen(page))
  await sheet(page, 'Shared').getByRole('button', { name: 'Done' }).click()
  await openTab(page, 'Activity')
  await expect(page.getByRole('main').getByRole('listitem')).toHaveCount(2)
  screens.push(await screen(page))
  await save(context, 'share', screens)
})

test('mistake', async ({ page, context }) => {
  await receive(page)
  await openLink(page, await request())
  const asked = sheet(page, 'Share your data?')
  await asked.getByText('Test a mistake').click()
  const choice = asked.getByRole('combobox', { name: 'What to do wrong' })
  await choice.selectOption('Wrong nonce')
  await choice.scrollIntoViewIfNeeded()
  const screens = [await screen(page)]
  await asked.getByRole('button', { name: 'Share' }).click()
  const refused = sheet(page, 'Mistake refused')
  await expect(refused.getByRole('status')).toBeVisible()
  screens.push(await screen(page))
  await refused.getByRole('button', { name: 'Protocol log' }).click()
  await expect(sheet(page, 'Protocol log').getByRole('listitem').first()).toBeVisible()
  screens.push(await screen(page))
  await save(context, 'mistake', screens)
})
