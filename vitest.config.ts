import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Worktrees have their own copy of the tests
    exclude: [...configDefaults.exclude, '.claude/worktrees/**'],
    // So that the test of the Android app can replace the native modules it uses
    server: { deps: { inline: [/@better-auth\/expo/] } },
  },
})
