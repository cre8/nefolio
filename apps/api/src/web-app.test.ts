import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { readPage } from './web-app.ts'

const PAGE = '<!doctype html><html><head><title>Nefolio</title></head></html>'
let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'nefolio-'))
})
afterEach(() => rmSync(root, { recursive: true }))

test('tells the web app where to report errors to, only when that is set', () => {
  expect(readPage(root)).toBeUndefined()
  writeFileSync(join(root, 'index.html'), PAGE)
  expect(readPage(root)).toBe(PAGE)
  expect(readPage(root, '')).toBe(PAGE)
  expect(readPage(root, 'https://key@o1.ingest.de.sentry.io/2?a="$&')).toContain(
    '<head><meta name="sentry-dsn" content="https://key@o1.ingest.de.sentry.io/2?a=&quot;$&amp;" /><title>'
  )
})
