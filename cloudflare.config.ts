import { defineConfig } from 'cf/config'

export default defineConfig({
  worker: {
    name: 'just-image-things',
    compatibilityDate: '2026-10-29',
    assets: { notFoundHandling: '404-page' },
    domains: ['image.ruxera.com'],
  },
})
