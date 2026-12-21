import { fileURLToPath, URL } from 'node:url'
import fs from 'node:fs'
import path from 'node:path'

import { defineConfig, Plugin } from 'vite'
import vue from '@vitejs/plugin-vue'
import vueDevTools from 'vite-plugin-vue-devtools'
import basicSsl from '@vitejs/plugin-basic-ssl'
import { templateCompilerOptions } from '@tresjs/core'

// Supported image extensions for the seed image dropdown
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.avif', '.gif', '.svg'])

const VIRTUAL_ID = 'virtual:seed-images'
const RESOLVED_ID = '\0' + VIRTUAL_ID

function seedImageIndexPlugin(): Plugin {
  const seedDir = path.resolve(__dirname, 'public/assets/images/seedimages')

  const getFiles = (): string[] => {
    try {
      return fs.readdirSync(seedDir)
        .filter(f => IMAGE_EXTS.has(path.extname(f).toLowerCase()))
        .sort()
    } catch {
      return []
    }
  }

  return {
    name: 'seed-image-index',
    resolveId(id) {
      if (id === VIRTUAL_ID) return RESOLVED_ID
    },
    load(id) {
      if (id === RESOLVED_ID) {
        return `export default ${JSON.stringify(getFiles())}`
      }
    },
    configureServer(server) {
      // Watch seedimages dir and invalidate the virtual module when files change
      server.watcher.add(seedDir)
      const invalidate = () => {
        const mod = server.moduleGraph.getModuleById(RESOLVED_ID)
        if (mod) server.moduleGraph.invalidateModule(mod)
        server.hot.send({ type: 'full-reload' })
      }
      server.watcher.on('add', f => { if (f.startsWith(seedDir)) invalidate() })
      server.watcher.on('unlink', f => { if (f.startsWith(seedDir)) invalidate() })
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  base: '/touchfractal/',
  plugins: [
    vue({
      // Other config
      ...templateCompilerOptions,
    }),
    vueDevTools(),
    basicSsl(),
    seedImageIndexPlugin(),
  ],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    host: true, // bind to 0.0.0.0 so LAN devices (iPad, etc.) can reach the dev server
    proxy: {
      // Proxy PartySocket connections to the local partykit dev server so the
      // HTTPS page can reach the plain-WS server without a mixed-content block.
      '/parties': {
        target: 'http://127.0.0.1:8787',
        ws: true,
        changeOrigin: true,
      },
    },
  },
})
