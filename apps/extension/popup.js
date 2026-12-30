import { getSettings } from './settings.js'
import { findNewerBuild } from './update.js'

const element = (/** @type {string} */ id) => /** @type {HTMLInputElement} */ (document.getElementById(id))
const enabled = element('enabled')
const walletUrl = element('wallet-url')
const message = element('message')

const settings = await getSettings()
enabled.checked = settings.enabled
walletUrl.value = settings.walletUrl

enabled.addEventListener('change', () => chrome.storage.local.set({ enabled: enabled.checked }))

document.querySelector('form')?.addEventListener('submit', async (event) => {
  event.preventDefault()
  const { protocol, hostname, origin } = new URL(walletUrl.value)
  if (protocol !== 'https:' && !(protocol === 'http:' && hostname === 'localhost')) {
    message.textContent = 'The address has to start with https://'
    return
  }
  await chrome.storage.local.set({ walletUrl: origin })
  walletUrl.value = origin
  message.textContent = 'Saved'
})

const openWallet = async (/** @type {string} */ path) => {
  await chrome.tabs.create({ url: (await getSettings()).walletUrl + path })
  window.close()
}
element('open').addEventListener('click', () => openWallet('/'))
element('get').addEventListener('click', () => openWallet('/get'))
const { version } = chrome.runtime.getManifest()
element('version').textContent = `Version ${version}`

const newerBuild = await findNewerBuild(version)
if (newerBuild) {
  const update = element('update')
  update.textContent = `Build ${newerBuild} is available. Get it`
  update.addEventListener('click', () => openWallet('/get'))
  update.hidden = false
}
