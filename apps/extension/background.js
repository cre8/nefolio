import { getSettings } from './settings.js'

/**
 * What a website asked for, while the wallet is open for it. There is one at a time. It is in the session storage, as
 * Chrome stops this script whenever it is idle.
 *
 * @typedef {{ type: 'link', url: string } | { type: 'dc-api', protocol: string, data: object, origin: string }} WalletRequest
 * @typedef {{
 *   request: WalletRequest
 *   callId?: string
 *   tabId: number
 *   documentId?: string
 *   walletTabId: number
 *   delivered?: boolean
 * }} Pending
 */

/** @returns {Promise<Pending | undefined>} */
const getPending = async () => {
  /** @type {{ pending?: Pending }} */
  const { pending } = await chrome.storage.session.get('pending')
  return pending
}

/** @param {Pending} pending */
const setPending = (pending) => chrome.storage.session.set({ pending })

/** @type {Promise<unknown>} */
let queue = Promise.resolve()

/**
 * Runs one action after the other, as each reads the state and then changes it.
 *
 * @template T
 * @param {() => Promise<T>} action
 * @returns {Promise<T>}
 */
function enqueue(action) {
  const result = queue.then(action)
  queue = result.catch((error) => console.error(error))
  return result
}

/** The scripts are only in the pages while the extension is on. Pages that are already open need a reload. */
async function registerScripts() {
  const { enabled, walletUrl } = await getSettings()
  await chrome.scripting.unregisterContentScripts()
  if (!enabled) return

  const wallet = `${walletUrl}/*`
  const everywhere = { matches: ['http://*/*', 'https://*/*'], excludeMatches: [wallet] }
  await chrome.scripting.registerContentScripts([
    { ...everywhere, id: 'content', js: ['content.js'], runAt: 'document_start', allFrames: true },
    // Only the page itself: a frame needs a permission for the Digital Credentials API, which Chrome then checks
    { ...everywhere, id: 'page', js: ['page.js'], runAt: 'document_start', world: 'MAIN' },
    { matches: [wallet], id: 'wallet', js: ['wallet.js'], runAt: 'document_start' },
  ])
}

/**
 * Tells the website the result. Without a `response` its call is cancelled.
 *
 * @param {Pending} pending
 * @param {object} [response]
 */
async function answer({ callId, tabId, documentId }, response) {
  if (!callId) return
  // Fails when the page is gone by now
  await chrome.tabs.sendMessage(tabId, { type: 'result', callId, response }, { documentId }).catch(() => undefined)
}

/** Ends the current request, and closes the wallet. */
async function endRequest(/** @type {object | undefined} */ response = undefined) {
  const pending = await getPending()
  if (!pending) return
  await chrome.storage.session.remove('pending')
  await answer(pending, response)
  await chrome.tabs.remove(pending.walletTabId).catch(() => undefined)
}

/**
 * @param {chrome.runtime.MessageSender} sender
 * @param {WalletRequest} request
 * @param {string} [callId]
 */
async function openWallet({ tab, documentId }, request, callId) {
  if (tab?.id === undefined) return
  await endRequest()

  const { walletUrl } = await getSettings()
  const { left = 0, top = 0, width = 0 } = await chrome.windows.get(tab.windowId)
  const size = { width: 440, height: 820 }
  const window = await chrome.windows.create({
    url: walletUrl,
    type: 'popup',
    ...size,
    left: Math.max(left, left + width - size.width - 24),
    top: top + 48,
  })
  const walletTabId = window?.tabs?.[0]?.id
  if (walletTabId === undefined) throw new Error('The wallet could not be opened')
  await setPending({ request, callId, tabId: tab.id, documentId, walletTabId })
}

/**
 * @param {any} message
 * @param {chrome.runtime.MessageSender} sender
 */
async function onPageMessage(message, sender) {
  if (message.type === 'link') return openWallet(sender, { type: 'link', url: message.url })
  if (message.type === 'dc-api' && sender.frameId === 0 && sender.origin) {
    // The origin is from Chrome. A page could claim to be another one
    const { protocol, data, callId } = message
    return openWallet(sender, { type: 'dc-api', protocol, data, origin: sender.origin }, callId)
  }
  if (message.type === 'abort' && (await getPending())?.callId === message.callId) await endRequest()
}

/**
 * The wallet is ready for the request, or done with it.
 *
 * @param {any} message
 * @param {chrome.runtime.MessageSender} sender
 */
async function onWalletMessage(message, sender) {
  const pending = await getPending()
  // It can also be open in another tab, without a request
  if (!pending || sender.tab?.id !== pending.walletTabId || sender.frameId !== 0) return { attached: false }

  if (message.type === 'ready') {
    // Only once, as many requests can't be opened again. The wallet also gets here when an issuer returns the user
    if (pending.delivered) return { attached: true }
    await setPending({ ...pending, delivered: true })
    return { attached: true, request: pending.request }
  }
  // The website continues, while the user still sees what they received. Closing the wallet then doesn't cancel the call
  if (message.type === 'answer') {
    await setPending({ ...pending, callId: undefined })
    await answer(pending, message.response)
  }
  if (message.type === 'finish') {
    const { response, redirectUri } = message
    // For a link, the website continues in its own tab. That is where a wallet app would return the user to as well
    if (pending.request.type === 'link' && /^https?:/i.test(redirectUri ?? '')) {
      await chrome.tabs
        .update(pending.tabId, { url: redirectUri, active: true })
        .catch(() => chrome.tabs.create({ url: redirectUri }))
    }
    await endRequest(response)
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  enqueue(async () => {
    const { walletUrl } = await getSettings()
    return sender.origin === walletUrl ? onWalletMessage(message, sender) : onPageMessage(message, sender)
  }).then(sendResponse, () => sendResponse({ failed: true }))
  return true
})

// The user closed the wallet
chrome.tabs.onRemoved.addListener((tabId) => {
  enqueue(async () => {
    if ((await getPending())?.walletTabId === tabId) await endRequest()
  })
})

chrome.runtime.onInstalled.addListener(() => enqueue(registerScripts))
chrome.runtime.onStartup.addListener(() => enqueue(registerScripts))
chrome.storage.local.onChanged.addListener(() => enqueue(registerScripts))
