import { type ConfigPlugin, withMainApplication } from 'expo/config-plugins'

// Before React Native starts, and in the process of the Digital Credentials screen too. What it reports doesn't go through
// `monitoring.ts`, so it removes values itself, as `scrubText` in `packages/monitoring` does
const START = `
    io.sentry.react.RNSentrySDK.init(this) { options ->
      options.setTag("part", "android")
      options.setBeforeSend { event, _ ->
        event.user = null
        event.serverName = null
        event.contexts.device?.apply { name = null; id = null }
        event.message?.apply { message = scrub(message); formatted = scrub(formatted); params = null }
        event.exceptions?.forEach { it.value = scrub(it.value) }
        event
      }
    }`

const SCRUB = String.raw`
private fun scrub(text: String?): String? = text
  ?.replace(Regex("\"[^\"]*[^\\w.\$/\"-][^\"]*\""), "\"[removed]\"")
  ?.replace(Regex("\\beyJ[\\w.~+/=-]*"), "[removed]")
  ?.replace(Regex("[?#][\\w.~%\\[\\]-]+=[^\\s\"'<>)]*"), "?[removed]")
  ?.replace(Regex("[^\\s@\"'<>/]+@[^\\s@\"'<>/]+\\.\\w+"), "[removed]")
  ?.replace(Regex("(?=[A-Za-z_+=-]*\\d)[\\w+=-]{24,}"), "[removed]")
`

/** Starts Sentry with the options in `sentry.options.json`, which the plugin of Sentry writes. */
export const withSentryStart: ConfigPlugin = (config) =>
  withMainApplication(config, (config) => {
    const { contents } = config.modResults
    if (contents.includes('RNSentrySDK.init')) return config
    const started = contents.replace('super.onCreate()', (call) => call + START)
    if (started === contents) throw new Error('Sentry could not be added to MainApplication')
    config.modResults.contents = started + SCRUB
    return config
  })
