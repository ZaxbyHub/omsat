import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['src/main/__tests__/**/*.test.ts'],
    environment: 'node',
    globals: false,
  },
  esbuild: {
    target: 'node18',
  },
})
