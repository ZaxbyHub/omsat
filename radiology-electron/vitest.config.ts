import { configDefaults, defineConfig } from 'vitest/config'

// Native acceptance specs launch the built Electron renderer. The
// guarded native runner supplies the disposable profile and fake-mic WAV.
const nativeAcceptanceSpecs = [
  'src/main/__tests__/closeout-native-discard.test.ts',
  'src/main/__tests__/closeout-discard-teardown.test.ts',
  'src/main/__tests__/closeout-stop-ownership.test.ts',
  'src/main/__tests__/closeout-retake-hit.test.ts',
  'src/main/__tests__/closeout-append-selection.test.ts',
  'src/main/__tests__/closeout-handoff-native.test.ts',
  'src/main/__tests__/closeout-zoom-reflow.test.ts',
  'src/main/__tests__/closeout-preview-reflow.test.ts',
  'src/main/__tests__/closeout-discard-contrast.test.ts',
  'src/main/__tests__/closeout-reflow-viewport.test.ts',
]

export default defineConfig({
  test: {
    include: [
      // PR-review PRR-001: src/main root-level *.test.ts files
      // (handleTranscribe.contract*, handleTranscribe*, env-propagation)
      // were never collected by the __tests__-only glob — the whole root
      // set (6 files) is verified green under the widened include.
      'src/main/**/*.test.{ts,js}',
      'src/renderer/__tests__/**/*.test.{ts,tsx}',
    ],
    // Per-glob projects so the renderer tests run under jsdom and the
    // main tests stay on node.
    projects: [
      {
        test: {
          name: 'main',
          include: ['src/main/**/*.test.{ts,js}'],
          exclude: process.env.OMSAT_TEST_APP_DIR
            ? configDefaults.exclude
            : [...configDefaults.exclude, ...nativeAcceptanceSpecs],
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
