/**
 * Runs next to the wallet, and connects it to the extension. Another website can't use this: its messages to the wallet
 * have that website as their source.
 */
window.addEventListener('message', async ({ source, data: message }) => {
  if (source !== window || message?.to !== 'eudi-test-wallet-extension') return
  const { type, response, redirectUri } = message
  const answer = await chrome.runtime.sendMessage({ type, response, redirectUri })
  if (type === 'ready') window.postMessage({ to: 'eudi-test-wallet', ...answer }, window.location.origin)
})
