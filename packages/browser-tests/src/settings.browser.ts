import type { Page } from '@playwright/test'
import { createWallet, expect, openLink, openTab, receive, request, sheet, test } from './wallet.ts'

test.beforeEach(async ({ page, authenticator: _ }) => createWallet(page))

/** The addresses of the trust lists of the test parties, which are also those of the server. */
const list = (name: string) => `${process.env.TEST_PARTIES_URL}/trust/${name}.jwt`

async function change(page: Page, setting: string, choice: string, text?: string) {
  await page.getByRole('main').getByRole('button', { name: setting }).click()
  const form = sheet(page, setting)
  await form.getByRole('radio', { name: choice, exact: true }).check()
  if (text !== undefined) await form.getByRole('textbox').fill(text)
  await form.getByRole('button', { name: 'Save' }).click()
  return form
}
const setting = (page: Page, name: string) => page.getByRole('main').getByRole('button', { name })

test('uses own trust lists, says so, and goes back to those of the server', async ({ page }) => {
  await receive(page)
  await openTab(page, 'Settings')
  await expect(setting(page, 'Trust lists')).toContainText('3 of the server')
  await change(page, 'Trust lists', 'Only my own', `${list('access')}\n${list('registration')}`)
  await expect(setting(page, 'Trust lists')).toContainText('Only 2 of your own')
  await expect(page.getByText('Access certificate authorities · yours')).toBeVisible()

  await openTab(page, 'Overview')
  await openLink(page, await request())
  const asked = sheet(page, 'Share your data?')
  await expect(asked.getByText('On your own trust list')).toBeVisible()
  await expect(asked.getByText('Your own settings are used')).toBeVisible()
  await expect(asked.getByText('Only 2 trust lists of your own')).toBeVisible()
  await asked.getByRole('button', { name: 'Decline' }).click()

  await openTab(page, 'Settings')
  await page.getByRole('button', { name: 'Back to the settings of the server' }).click()
  await expect(setting(page, 'Trust lists')).toContainText('3 of the server')
  await expect(page.getByRole('button', { name: 'Back to the settings of the server' })).toHaveCount(0)

  await openTab(page, 'Overview')
  await openLink(page, await request())
  await expect(asked.getByText('Trusted.')).toBeVisible()
  await expect(asked.getByText('Your own settings are used')).toHaveCount(0)
})

test('refuses a verifier that the own lists do not have, and shows the setup in the log', async ({ page }) => {
  await openTab(page, 'Settings')
  await change(page, 'Trust lists', 'Only my own', 'none')
  await expect(setting(page, 'Trust lists')).toContainText('None, as you chose')
  await change(page, 'Verifiers that are not trusted', 'Always refuse them')
  await expect(setting(page, 'Verifiers that are not trusted')).toContainText('Refused · your setting')

  await openTab(page, 'Overview')
  await openLink(page, await request())
  const paste = sheet(page, 'Paste a link')
  await expect(paste.getByRole('alert')).toContainText('The verifier is not trusted')
  await paste.getByRole('button', { name: 'Protocol log' }).click()
  await expect(sheet(page, 'Protocol log').getByText('Your settings: No trust lists')).toBeVisible()
})

test('says what is wrong with a list, before and after it is saved', async ({ page }) => {
  await openTab(page, 'Settings')
  const form = await change(page, 'Trust lists', 'Those of the server and my own', 'lists.example')
  await expect(form.getByRole('alert')).toContainText('This is not an address: lists.example')

  const missing = list('missing')
  await form.getByRole('textbox').fill(missing)
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(form).toHaveCount(0)
  const problem = page.getByRole('main').getByRole('alert')
  await expect(problem).toContainText('Your trust list could not be loaded. The server returned status 404')
  await expect(problem).toContainText(missing)
})

test('sets up the wallet for the public test services with one tap', async ({ page }) => {
  // The server would load the lists of others
  await page.route('**/api/trust-lists', (route) => route.fulfill({ json: [] }))
  await openTab(page, 'Settings')
  await page.getByRole('button', { name: 'Use this setup' }).click()
  await expect(page.getByRole('status')).toHaveText('In use')
  await expect(setting(page, 'Trust lists')).toContainText('Only 6 of your own')
  await expect(setting(page, 'Verifiers that are not trusted')).toContainText('Refused')
})

test('keeps everything in the protocol log when asked to, and can still export it without that', async ({ page }) => {
  await openTab(page, 'Settings')
  await expect(setting(page, 'Protocol log')).toContainText('Without secrets and your data')
  await change(page, 'Protocol log', 'Everything')
  await expect(setting(page, 'Protocol log')).toContainText('Everything')
  await openTab(page, 'Overview')
  await receive(page)

  await openTab(page, 'Activity')
  await page.getByRole('main').getByRole('button').first().click()
  await page.getByRole('button', { name: 'Protocol log' }).click()
  const log = sheet(page, 'Protocol log')
  await expect(log.getByText('Tokens, codes and the values of your data are hidden.')).toBeVisible()
  await expect(log.getByText('Erika')).toHaveCount(0)
  await log.getByRole('checkbox', { name: 'Show secrets and my data' }).check()
  await expect(log.getByText('This has tokens, codes, credentials')).toBeVisible()
  await expect(log.getByText('Erika').first()).toBeAttached()

  const exported = async (name: string) => {
    const [download] = await Promise.all([page.waitForEvent('download'), log.getByRole('link', { name }).click()])
    const chunks: Buffer[] = []
    for await (const chunk of await download.createReadStream()) chunks.push(chunk as Buffer)
    return { file: download.suggestedFilename(), content: Buffer.concat(chunks).toString() }
  }
  const clean = await exported('Export without secrets and my data')
  expect(clean.file).toBe('protocol-log.json')
  expect(clean.content).toContain('[hidden]')
  expect(clean.content).not.toContain('Erika')
  const full = await exported('Export with secrets and my data')
  expect(full.file).toBe('protocol-log-with-personal-data.json')
  expect(full.content).toContain('Erika')
})
