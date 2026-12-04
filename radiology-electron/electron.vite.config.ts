import { readFileSync } from 'fs'
import { resolve } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import type { Plugin } from 'vite'

/**
 * The renderer bundles Lucide icon path data (src/renderer/src/ui/icons.tsx), whose ISC/MIT
 * licence asks that its notice travel with every copy (issue #64, prerequisite 5). Emit the
 * vendored notice, byte for byte, into out/renderer; electron-builder packs all of out/ into
 * the app (electron-builder.yml "files"), so no packaging config changes. Pinned by
 * src/renderer/__tests__/lucide-notice-shipping.test.ts.
 */
export const LUCIDE_NOTICE_FILE = 'licenses/lucide-NOTICE.md'
export function shipLucideNotice(): Plugin {
  return {
    name: 'omsat-ship-lucide-notice',
    apply: 'build',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: LUCIDE_NOTICE_FILE,
        source: readFileSync(resolve('src/renderer/src/ui/NOTICE.md'))
      })
    }
  }
}

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: {
          index: resolve('src/main/index.ts')
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: {
          index: resolve('src/preload/index.ts')
        }
      }
    }
  },
  renderer: {
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src')
      }
    },
    plugins: [react(), shipLucideNotice()],
    build: {
      rollupOptions: {
        input: {
          index: resolve('src/renderer/index.html')
        }
      }
    }
  }
})
