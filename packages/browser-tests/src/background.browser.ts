import type { Page } from '@playwright/test'
import { createWallet, credentials, expect, offer, openLink, openTab, sheet, test } from './wallet.ts'

/** Accepts an offer of an issuer that needs some seconds more. */
async function requestDeferred(page: Page, seconds: number) {
  await openLink(page, await offer(`deferred=${seconds}`))
  await sheet(page, 'Add to your wallet?').getByRole('button', { name: 'Add', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Done' }).click()
}
const activityTab = (page: Page) => page.getByRole('navigation').getByRole('button', { name: /^Activity/ })

test('a credential arrives while the wallet is closed, and is marked as new', async ({ page, authenticator: _ }) => {
  test.setTimeout(120_000)
  await createWallet(page)
  await requestDeferred(page, 1)
  await expect(page.getByText('The wallet keeps asking, also when it is closed.')).toBeVisible()
  await expect(activityTab(page)).toHaveAccessibleName('Activity')
  await page.goto('about:blank')

  // Without the page, as that would ask the issuer itself. The browser has the cookie of the wallet
  const history = async () => (await page.request.get('/api/history')).json()
  await expect.poll(history, { timeout: 60_000 }).toMatchObject([{ status: 'completed', unseen: true }])

  await page.goto('/')
  await expect(credentials(page)).toHaveCount(1)
  await expect(activityTab(page)).toHaveAccessibleName('Activity, 1 new')
  await activityTab(page).click()
  await expect(page.getByRole('main').getByText('New', { exact: true })).toBeVisible()
  await expect(activityTab(page)).toHaveAccessibleName('Activity')
  // It stays marked while the user looks at it, but not on the next visit
  await expect(page.getByRole('main').getByText('New', { exact: true })).toBeVisible()
  await openTab(page, 'Overview')
  await activityTab(page).click()
  await expect(page.getByRole('main').getByText('Added')).toBeVisible()
  await expect(page.getByRole('main').getByText('New', { exact: true })).toHaveCount(0)
})

/** In place of the push service of the browser, which would be asked over the internet. */
async function fakePushService(page: Page) {
  await page.addInitScript(() => {
    const encode = (bytes: ArrayBuffer) =>
      btoa(String.fromCharCode(...new Uint8Array(bytes)))
        .replaceAll('+', '-')
        .replaceAll('/', '_')
        .replaceAll('=', '')
    const read = () => {
      const saved = localStorage.getItem('subscription')
      if (!saved) return null
      const json = JSON.parse(saved)
      const applicationServerKey = Uint8Array.from(
        atob(json.serverKey.replaceAll('-', '+').replaceAll('_', '/')),
        (character) => character.charCodeAt(0)
      ).buffer
      return {
        endpoint: json.endpoint,
        options: { applicationServerKey },
        toJSON: () => json,
        unsubscribe: async () => {
          localStorage.removeItem('subscription')
          return true
        },
      } as unknown as PushSubscription
    }
    PushManager.prototype.getSubscription = async () => read()
    PushManager.prototype.subscribe = async (options) => {
      const curve = { name: 'ECDH', namedCurve: 'P-256' }
      const { publicKey } = await crypto.subtle.generateKey(curve, true, ['deriveBits'])
      const p256dh = encode(await crypto.subtle.exportKey('raw', publicKey))
      const auth = encode(crypto.getRandomValues(new Uint8Array(16)).buffer)
      const json = {
        endpoint: `https://push.example/${crypto.randomUUID()}`,
        keys: { p256dh, auth },
        serverKey: options?.applicationServerKey,
      }
      localStorage.setItem('subscription', JSON.stringify(json))
      return read() as PushSubscription
    }
  })
}

test('turns notifications on and off, and shows them', async ({ page, context, authenticator: _ }) => {
  const origin = process.env.WALLET_URL ?? ''
  await fakePushService(page)
  await context.grantPermissions(['notifications'], { origin })
  const client = await context.newCDPSession(page)
  let registrationId = ''
  client.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => {
    registrationId = registrations.find(({ scopeURL }) => scopeURL.startsWith(origin))?.registrationId ?? ''
  })
  await client.send('ServiceWorker.enable')
  await createWallet(page)
  await page.evaluate(() => navigator.serviceWorker.ready)
  const subscriptions = async () => (await (await page.request.get('/api/push')).json()).subscriptions

  await openTab(page, 'Settings')
  await page.getByRole('button', { name: 'Turn on notifications' }).click()
  await expect(page.getByRole('button', { name: 'Turn off notifications' })).toBeVisible()
  expect(await subscriptions()).toMatchObject([{ current: true }])
  await page.reload()
  await openTab(page, 'Settings')
  await expect(page.getByRole('button', { name: 'Turn off notifications' })).toBeVisible()

  // The operator has another key now, so nothing would arrive
  const original = await page.evaluate(() => localStorage.getItem('subscription') ?? '')
  await page.evaluate((saved) => {
    localStorage.setItem('subscription', JSON.stringify({ ...JSON.parse(saved), serverKey: 'AAAA' }))
  }, original)
  await page.reload()
  await openTab(page, 'Settings')
  await page.getByRole('button', { name: 'Turn on notifications' }).click()
  await expect(page.getByRole('button', { name: 'Turn off notifications' })).toBeVisible()
  expect(await subscriptions()).toMatchObject([{ current: true }])

  const data = '{"news":"arrived"}'
  // Again until it shows, as Chrome lost one once. The second replaces the first, so there is never more than one
  const shown = async () => {
    await client.send('ServiceWorker.deliverPushMessage', { origin, registrationId, data })
    return page.evaluate(async () => {
      const notifications = await (await navigator.serviceWorker.ready).getNotifications()
      return notifications.map(({ title, body }) => ({ title, body }))
    })
  }
  await expect.poll(shown).toEqual([{ title: 'A credential arrived', body: 'Open Nefolio to see it.' }])

  await page.getByRole('button', { name: 'Turn off notifications' }).click()
  await expect(page.getByRole('button', { name: 'Turn on notifications' })).toBeVisible()
  expect(await subscriptions()).toEqual([])

  // Signing out ends them too
  await page.getByRole('button', { name: 'Turn on notifications' }).click()
  await expect(page.getByRole('button', { name: 'Turn off notifications' })).toBeVisible()
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Create with a passkey' })).toBeVisible()
  expect(await page.evaluate(() => localStorage.getItem('subscription'))).toBeNull()
})

test('says why the notifications could not be loaded', async ({ page, authenticator: _ }) => {
  await page.route('**/api/push', (route) =>
    route.fulfill({ status: 429, json: { error: 'too_many_requests', message: 'Too many requests. Try again in 9 s' } })
  )
  await createWallet(page)
  await openTab(page, 'Settings')
  await expect(page.getByRole('heading', { name: 'Notifications' })).toBeVisible()
  await expect(page.getByText('Too many requests. Try again in 9 s')).toBeVisible({ timeout: 15_000 })
})

test('says how to allow notifications when the browser blocks them', async ({ page, authenticator: _ }) => {
  await page.addInitScript(() => {
    Notification.requestPermission = async () => 'denied'
  })
  await createWallet(page)
  await page.evaluate(() => navigator.serviceWorker.ready)
  await openTab(page, 'Settings')
  await page.getByRole('button', { name: 'Turn on notifications' }).click()
  await expect(page.getByRole('alert')).toContainText('The browser does not allow notifications of Nefolio')
  await expect(page.getByRole('button', { name: 'Turn on notifications' })).toBeVisible()
})
