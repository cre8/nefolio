import { existsSync, readFileSync } from 'node:fs'

const escapeAttribute = (value: string) => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;')

/**
 * The page of the built web app, or `undefined` when there is none. It tells the web app where to report errors to, as the
 * published image is the same for everyone and must not report to anyone by itself.
 */
export function readPage(root: string, sentryDsn?: string): string | undefined {
  const file = `${root}/index.html`
  if (!existsSync(file)) return undefined
  const page = readFileSync(file, 'utf8')
  if (!sentryDsn) return page
  return page.replace('<head>', (head) => `${head}<meta name="sentry-dsn" content="${escapeAttribute(sentryDsn)}" />`)
}
