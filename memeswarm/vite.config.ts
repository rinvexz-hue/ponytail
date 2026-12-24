import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Same fallback routes as vercel.json, for local development.
const via = (host: string, target: string) => ({
  [`/x/${host}`]: { target, changeOrigin: true, rewrite: (p: string) => p.replace(`/x/${host}`, '') },
})

export default defineConfig({
  plugins: [react()],
  envPrefix: ['VITE_', 'VERCEL_GIT_COMMIT_SHA'], // the header shows which version is live
  server: {
    port: 5173,
    proxy: {
      ...via('gecko', 'https://api.geckoterminal.com'),
      ...via('dex', 'https://api.dexscreener.com'),
      ...via('rug', 'https://api.rugcheck.xyz'),
      ...via('kraken', 'https://api.kraken.com'),
    },
  },
})
