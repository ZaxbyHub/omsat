// Vitest setup for renderer tests.
// - Loads @testing-library/jest-dom matchers (toBeInTheDocument, etc.).
// - Auto-cleans up after each test (RTL's `cleanup()`).
// - Polyfills / stubs the browser/electron bits App.tsx and the hook reach.
import '@testing-library/jest-dom/vitest';
import { afterEach } from 'vitest';
import { cleanup } from '@testing-library/react';
import { useAppStore } from '../src/stores/appStore';

afterEach(() => {
  cleanup();
  useAppStore.getState().cancelDiscard();
  // Suite-level store hygiene (review PRR-004): the per-file resetStore
  // blocks predate the fields issue #18 added, so release the module-level
  // toggle latch via its owning action and clear those fields here — within
  // a file, a stale recorderNotice/sessionEpoch/recordingStatus from an
  // earlier test must not bleed into the next.
  useAppStore.getState().setRecording(false);
  useAppStore.setState({
    recordingStatus: 'idle',
    sessionEpoch: 0,
    recorderNotice: null,
    clearArmed: false,
    highpassHz: 100,
    backendProgress: null,
  });
});

// Minimal window.electronAPI stub so the hook and App.tsx don't crash on import.
if (typeof window !== 'undefined' && !(window as any).electronAPI) {
  (window as any).electronAPI = {
    transcribeAudio: async () => ({ text: '' }),
    startRecording: async () => undefined,
    stopRecording: async () => undefined,
    getBackendInfo: async () => ({ status: 'ready' }),
    on: () => () => undefined,
  };
}
