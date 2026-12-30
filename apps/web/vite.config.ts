import { cloudflare } from '@cloudflare/vite-plugin'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'

export default defineConfig(({ mode }) => ({
  plugins: [
    react(),
    tailwindcss(),
    // Runs the API in the Workers runtime. Without it the API is a Node.js server, see `apps/api/src/main.ts`
    mode === 'cloudflare' && cloudflare(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['icon.svg'],
      manifest: {
        name: 'EUDI Test Wallet',
        short_name: 'Test Wallet',
        description: 'A wallet to test EUDI issuers and verifiers with',
        display: 'standalone',
        theme_color: '#eceef3',
        background_color: '#eceef3',
        icons: [{ src: 'icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' }],
      },
      // Only the app itself is cached. Credentials stay on the server
      workbox: { navigateFallbackDenylist: [/^\/(api|\.well-known)\//] },
    }),
  ],
  server: {
    port: 5173,
    strictPort: true,
    proxy:
      mode === 'cloudflare' ? undefined : { '/api': 'http://localhost:3000', '/.well-known': 'http://localhost:3000' },
  },
}))
