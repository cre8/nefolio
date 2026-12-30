const DEFAULTS = { enabled: true, walletUrl: 'https://nefolio.eudi-wallet.dev' }

/**
 * `walletUrl` is an origin, without a slash at the end.
 *
 * @returns {Promise<typeof DEFAULTS>}
 */
export const getSettings = () => chrome.storage.local.get(DEFAULTS)
