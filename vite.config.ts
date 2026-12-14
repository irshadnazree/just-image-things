import { resolve } from 'node:path'
import { cloudflare } from '@cloudflare/vite-plugin'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// WARNING: keep in sync with SITE_DIR in cli/agent.ts.
const AGENT_SITE_DIR = 'node_modules/.cache/just-image-things/agent-site'

const ISOLATION_HEADERS = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
}

const PRODUCTION_INPUTS = {
  main: resolve(import.meta.dirname, 'index.html'),
  generate: resolve(import.meta.dirname, 'generate.html'),
  videoFrames: resolve(import.meta.dirname, 'video-frames.html'),
  notFound: resolve(import.meta.dirname, '404.html'),
}

export default defineConfig(({ mode }) => ({
  ...(mode === 'agent'
    ? {
        plugins: [],
        publicDir: false,
        build: {
          outDir: AGENT_SITE_DIR,
          emptyOutDir: true,
          chunkSizeWarningLimit: 800,
          rollupOptions: { input: resolve(import.meta.dirname, 'agent.html') },
        },
      }
    : {
        plugins: [react(), cloudflare()],
        build: { chunkSizeWarningLimit: 800, rollupOptions: { input: PRODUCTION_INPUTS } },
      }),
  server: { headers: ISOLATION_HEADERS },
  preview: { headers: ISOLATION_HEADERS },
  worker: { format: 'es' },
  // WARNING: the codecs locate their .wasm files via import.meta.url, which pre-bundling breaks.
  optimizeDeps: {
    exclude: [
      '@jsquash/avif',
      '@jsquash/jpeg',
      '@jsquash/jxl',
      '@jsquash/oxipng',
      '@jsquash/png',
      '@jsquash/webp',
    ],
  },
}))
