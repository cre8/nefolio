import { defineConfig } from '@playwright/test'
import tests from './playwright.config.ts'

/** Takes the pictures in `docs/images`, see docs/architecture.md. They are no tests, so CI doesn't take them. */
export default defineConfig(tests, {
  testMatch: '*.docs.ts',
  use: {
    viewport: { width: 390, height: 780 },
    deviceScaleFactor: 2,
    colorScheme: 'light',
    trace: 'off',
    screenshot: 'off',
  },
})
