import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'

export default defineConfig({
  root: fileURLToPath(new URL('./web/', import.meta.url)),
  plugins: [react()],
  envDir: false,
  envPrefix: 'SISPACE_CLIENT_PUBLIC_',
  build: {
    outDir: fileURLToPath(new URL('./dist/', import.meta.url)),
    emptyOutDir: true,
    sourcemap: false,
    license: { fileName: 'THIRD-PARTY-NOTICES.md' },
    target: 'es2022',
    assetsInlineLimit: 0,
  },
})
