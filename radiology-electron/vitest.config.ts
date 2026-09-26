import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: [
      'src/main/__tests__/**/*.test.{ts,js}',
      'src/renderer/__tests__/**/*.test.{ts,tsx}',
    ],
    // Per-glob projects so the renderer tests run under jsdom and the
    // main tests stay on node.
    projects: [
      {
        test: {
          name: 'main',
          include: ['src/main/__tests__/**/*.test.{ts,js}'],
          environment: 'node',
          globals: false,
        },
        esbuild: { target: 'node18' },
      },
      {
        test: {
          name: 'renderer',
          include: ['src/renderer/__tests__/**/*.test.{ts,tsx}'],
          environment: 'jsdom',
          globals: false,
          setupFiles: ['src/renderer/__tests__/setup.ts'],
        },
        esbuild: { target: 'node18' },
      },
    ],
  },
})
