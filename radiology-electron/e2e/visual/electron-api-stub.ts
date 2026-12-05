/**
 * The electronAPI stub seam for browser-run smokes (issue #64; #65 extends it).
 *
 * The renderer touches window.electronAPI at render time, so a page served from a static
 * build needs the preload surface before any app script runs: `installElectronApiStub` is
 * passed to page.addInitScript and runs in the page. It is serialized, so it must stay
 * self-contained (no imports, no closure over module scope).
 *
 * Deterministic transcription: transcribeAudio answers according to `window.__omsatSmoke.mode`,
 * which the spec flips between phases:
 *   'draft'  -> { text: draftText }         (the live draft preview while recording)
 *   'commit' -> { text: commitText }        (a committed window, including the final one on stop)
 *   'error'  -> { error, code }             (a worker failure: a persistent error toast)
 */
export interface SmokeConfig {
  /** 'ready' (default) or 'error': what getBackendInfo reports at startup. */
  backend: 'ready' | 'error';
  mode: 'draft' | 'commit' | 'error';
  draftText: string;
  commitText: string;
  corrections: Record<string, string>;
}

export const DEFAULT_SMOKE_CONFIG: SmokeConfig = {
  backend: 'ready',
  mode: 'draft',
  draftText: 'Findings: the lungs are clear without focal',
  commitText: 'Findings: the lungs are clear without focal consolidation.',
  corrections: { 'new monia': 'pneumonia', 'plural fusion': 'pleural effusion' },
};

export function installElectronApiStub(config: SmokeConfig): void {
  const state = {
    ...config,
    calls: [] as Array<{ bytes: number; mode: string }>,
  };
  (window as unknown as Record<string, unknown>).__omsatSmoke = state;
  const listeners: Record<string, Array<(...args: unknown[]) => void>> = {};
  const ready = state.backend === 'ready';
  const info = {
    runtime: 'ONNX Runtime 1.20 (CPU)',
    device: 'CPU',
    model: 'MedASR CTC (smoke stub)',
    ready,
    status: ready ? 'ready' : 'error',
    message: ready ? 'Ready' : 'Model files failed verification (smoke stub)',
  };
  (window as unknown as Record<string, unknown>).electronAPI = {
    startRecording: async () => undefined,
    stopRecording: async () => ({ success: true }),
    getBackendInfo: async () => info,
    transcribeAudio: async (audio: Uint8Array) => {
      state.calls.push({ bytes: audio?.byteLength ?? 0, mode: state.mode });
      if (state.mode === 'draft') return { text: state.draftText };
      if (state.mode === 'error') {
        return { error: 'Inference worker exited unexpectedly', code: 'WORKER_CRASHED' };
      }
      return { text: state.commitText };
    },
    getVocabularyTerms: async () => ({ corrections: { ...state.corrections } }),
    addVocabularyTerm: async (spoken: string, correct: string) => {
      state.corrections[spoken] = correct;
    },
    deleteVocabularyTerm: async (spoken: string) => {
      delete state.corrections[spoken];
      return true;
    },
    restartBackend: async () => ({ success: true }),
    setAlwaysOnTop: async () => ({ success: true }),
    on: (channel: string, cb: (...args: unknown[]) => void) => {
      (listeners[channel] ||= []).push(cb);
      return () => {
        listeners[channel] = (listeners[channel] || []).filter((l) => l !== cb);
      };
    },
  };
}
