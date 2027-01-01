import { defineConfig } from '@playwright/test'
import tests from './playwright.config.ts'

/** Runs tests of Wallet QA with the web app, see docs/testing.md. They need the service of others, so CI doesn't run them. */
export default defineConfig(tests, {
  testMatch: '*.wallet-qa.ts',
  // The issuer, the verifier and the trust lists are on the internet
  timeout: 120_000,
  expect: { timeout: 30_000 },
})
