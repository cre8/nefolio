import { defineConfig } from '@playwright/test'

const ci = Boolean(process.env.CI)

export default defineConfig({
  testDir: 'src',
  // Not `.test.ts` or `.spec.ts`, as Vitest would run those too
  testMatch: '*.browser.ts',
  globalSetup: './src/servers.ts',
  fullyParallel: true,
  workers: ci ? 2 : 3,
  forbidOnly: ci,
  // None, so that a test that only works sometimes shows
  retries: 0,
  reporter: ci ? [['list'], ['github'], ['html', { open: 'never' }]] : 'list',
  // For a busy computer. Only a test that fails takes this long
  timeout: 60_000,
  expect: { timeout: 15_000 },
  use: {
    // CI installs Chromium. Elsewhere the Chrome that is there is used, so nothing has to be downloaded
    channel: ci ? 'chromium' : 'chrome',
    locale: 'en-GB',
    // The wallet then has no animations to wait for
    contextOptions: { reducedMotion: 'reduce' },
    // Without a film of it, which slows down all tests
    trace: { mode: 'retain-on-failure', screenshots: false },
    screenshot: 'only-on-failure',
  },
})
