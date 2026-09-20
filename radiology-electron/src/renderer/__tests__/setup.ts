// Vitest setup for renderer tests.
// - Loads @testing-library/jest-dom matchers (toBeInTheDocument, etc.).
// - Auto-cleans up after each test (RTL's `cleanup()`).
// - Polyfills / stubs the browser/electron bits App.tsx and the hook reach.
import '@testing-library/jest-dom/vitest';
import { afterEach } from 'vitest';
import { cleanup } from '@testing-library/react';

afterEach(() => {
  cleanup();
});

// Minimal window.electronAPI stub so the hook and App.tsx don't crash on import.
if (typeof window !== 'undefined' && !(window as any).electronAPI) {
  (window as any).electronAPI = {
    transcribeAudio: async () => ({ text: '' }),
    startRecording: async () => undefined,
    stopRecording: async () => undefined,
    getBackendInfo: async () => ({ status: 'ready' }),
    on: () => () => undefined,
    off: () => undefined,
  };
}
