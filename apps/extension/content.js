/** Runs next to each page, where the page can't change it. Catches wallet links, and passes on calls from `page.js`. */
const WALLET_LINK = /^(openid4vp|openid-credential-offer|haip|haip-vp|haip-vci|eudi-openid4vp):/i

let enabled = true
chrome.storage.local.onChanged.addListener(({ enabled: change }) => {
  if (change) enabled = change.newValue !== false
})
/** Without an id the extension was updated or removed, and this page needs a reload to use it again. */
const isActive = () => enabled && chrome.runtime?.id !== undefined

const openLink = (/** @type {string} */ url) => chrome.runtime.sendMessage({ type: 'link', url })

// Also sees when a script opens a link
window.navigation.addEventListener('navigate', (event) => {
  if (!WALLET_LINK.test(event.destination.url) || !event.cancelable || !isActive()) return
  event.preventDefault()
  openLink(event.destination.url)
})

// But not a link that opens in another tab
window.addEventListener('click', (event) => {
  const link = event.composedPath().find((node) => node instanceof HTMLAnchorElement)
  if (!link || event.defaultPrevented || !WALLET_LINK.test(link.href) || !isActive()) return
  const inThisTab = ['', '_self', '_top', '_parent'].includes(link.target.toLowerCase())
  if (inThisTab && !event.ctrlKey && !event.metaKey && !event.shiftKey) return
  event.preventDefault()
  openLink(link.href)
})

const reply = (/** @type {string} */ callId, /** @type {object} */ message = {}) =>
  window.postMessage({ to: 'nefolio-page', callId, ...message }, window.location.origin)

/** The call that waits for the user to choose, and how to take the question away again. */
let choosing = { callId: '', close: () => {} }

window.addEventListener('message', async ({ source, data: message }) => {
  if (source !== window || message?.to !== 'nefolio-extension') return
  const { type, callId } = message
  if (type === 'abort') {
    if (choosing.callId === callId) choosing.close()
    if (isActive()) chrome.runtime.sendMessage({ type, callId })
  }
  if (type !== 'dc-api') return
  if (!isActive()) return reply(callId, { native: true })

  const choice = message.hasNative ? await chooseWallet(callId, message.protocol === 'openid4vci-v1') : 'test-wallet'
  if (choice === 'native') return reply(callId, { native: true })
  if (choice === 'cancel') return reply(callId)
  const { protocol, data } = message
  const result = await chrome.runtime.sendMessage({ type, callId, protocol, data })
  if (result?.failed) reply(callId)
})

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === 'result') reply(message.callId, { response: message.response })
})

const STYLE = `
  dialog {
    box-sizing: border-box; width: min(24rem, calc(100vw - 2rem)); padding: 1.5rem; border: 0; border-radius: 1.25rem;
    font: 1rem/1.5 system-ui, sans-serif; color: #14161d; background: #fff; box-shadow: 0 1rem 4rem rgb(0 0 0 / .35);
  }
  dialog::backdrop { background: rgb(0 0 0 / .5) }
  h2 { margin: 0 0 .25rem; font-size: 1.25rem; line-height: 1.3 }
  p { margin: 0 0 1.25rem; color: #555b6b }
  button {
    display: block; width: 100%; min-height: 3rem; margin-top: .75rem; padding: .5rem 1rem; border: 0;
    border-radius: 999px; font: inherit; font-weight: 600; cursor: pointer; color: inherit; background: #e9ebf0;
  }
  button.main { color: #fff; background: #14161d }
  button.plain { background: none }
  button:focus-visible { outline: 3px solid #3b6cf6; outline-offset: 2px }
  @media (prefers-color-scheme: dark) {
    dialog { color: #f2f3f7; background: #1b1e27 }
    p { color: #a9afbf }
    button { background: #2c303c }
    button.main { color: #14161d; background: #f2f3f7 }
    button.plain { background: none }
  }
`

/**
 * Asks in the page, and not in a window of the extension: the click also counts as one on the page, which Chrome needs
 * before it opens its own dialog.
 *
 * @param {string} callId
 * @param {boolean} isOffer
 * @returns {Promise<string>}
 */
function chooseWallet(callId, isOffer) {
  choosing.close()
  return new Promise((resolve) => {
    const host = document.createElement('div')
    const root = host.attachShadow({ mode: 'closed' })
    const style = document.createElement('style')
    style.textContent = STYLE
    const dialog = document.createElement('dialog')
    const title = document.createElement('h2')
    title.textContent = 'Which wallet do you want to use?'
    title.id = 'title'
    dialog.setAttribute('aria-labelledby', title.id)
    const text = document.createElement('p')
    text.textContent = isOffer
      ? `${window.location.host} offers a credential for your wallet.`
      : `${window.location.host} asks for data from your wallet.`
    dialog.append(title, text)
    for (const [value, label, className] of [
      ['test-wallet', 'Nefolio', 'main'],
      ['native', 'Another wallet, with Chrome', ''],
      ['cancel', 'Cancel', 'plain'],
    ]) {
      const button = document.createElement('button')
      button.type = 'button'
      button.textContent = label ?? ''
      button.className = className ?? ''
      button.addEventListener('click', () => dialog.close(value))
      dialog.append(button)
    }
    // Also with the escape key, which leaves the value empty
    dialog.addEventListener('close', () => {
      host.remove()
      choosing = { callId: '', close: () => {} }
      resolve(dialog.returnValue || 'cancel')
    })
    choosing = { callId, close: () => dialog.close('cancel') }
    root.append(style, dialog)
    document.documentElement.append(host)
    dialog.showModal()
  })
}
