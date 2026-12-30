import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // So that the test of the Android app can replace the native modules it uses
    server: { deps: { inline: [/@better-auth\/expo/] } },
  },
})
