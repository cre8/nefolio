import { cloudflare } from '@cloudflare/vite-plugin'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { SECURITY_HEADERS } from '@wallet/api/security-headers'
import { defineConfig, type Plugin } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'

/** Cloudflare serves the files of the web app itself, with the headers in the file `_headers`. */
const securityHeaders: Plugin = {
  name: 'security-headers',
  apply: 'build',
  applyToEnvironment: ({ name }) => name === 'client',
  generateBundle() {
    const lines = Object.entries(SECURITY_HEADERS).map(([name, value]) => `  ${name}: ${value}`)
    this.emitFile({ type: 'asset', fileName: '_headers', source: ['/*', ...lines, ''].join('\n') })
  },
}

// Set by `scripts/dev.ts`, so that several worktrees can run at once
const port = Number(process.env.WEB_PORT ?? 5173)
const apiUrl = process.env.API_URL ?? 'http://localhost:3000'

export default defineConfig(({ mode }) => ({
  // The settings show it. Only the workflow sets it, see .github/workflows/ci.yml
  define: { 'import.meta.env.VITE_COMMIT': JSON.stringify(process.env.COMMIT?.slice(0, 7) ?? '') },
  plugins: [
    react(),
    tailwindcss(),
    securityHeaders,
    // Runs the API in the Workers runtime. Without it the API is a Node.js server, see `apps/api/src/main.ts`
    mode === 'cloudflare' && cloudflare(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['favicon.svg', 'favicon.ico', 'apple-touch-icon.png'],
      manifest: {
        name: 'Nefolio',
        short_name: 'Nefolio',
        description: 'A wallet to test EUDI issuers and verifiers with',
        display: 'standalone',
        theme_color: '#eceef3',
        background_color: '#eceef3',
        icons: [
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      // Only the app itself is cached. Credentials stay on the server
      workbox: { navigateFallbackDenylist: [/^\/(api|\.well-known)\//] },
    }),
  ],
  server: {
    port,
    strictPort: true,
    proxy: mode === 'cloudflare' ? undefined : { '/api': apiUrl, '/.well-known': apiUrl },
  },
}))
