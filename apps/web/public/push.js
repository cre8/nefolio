/* Part of the service worker. A message only says whether something arrived or failed, see push-subscriptions.ts in the API */
const TEXTS = {
  arrived: ['A credential arrived', 'Open Nefolio to see it.'],
  failed: ['There is a problem with a credential', 'Open Nefolio to see what happened.'],
}

self.addEventListener('push', (event) => {
  let news
  try {
    news = event.data.json().news
  } catch {}
  const [title, body] = TEXTS[news] ?? ['There is something new in your wallet', 'Open Nefolio to see it.']
  // The next one replaces it
  event.waitUntil(self.registration.showNotification(title, { body, tag: 'news', icon: '/icon-192.png' }))
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const open = async () => {
    const [page] = await self.clients.matchAll({ type: 'window' })
    return page ? page.focus() : self.clients.openWindow('/')
  }
  event.waitUntil(open())
})
