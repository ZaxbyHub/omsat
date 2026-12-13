/**
 * The electronAPI stub seam for browser-run smokes (issue #64; grown by #65 for the sweep).
 *
 * The renderer touches window.electronAPI at render time, so a page served from a static
 * build needs the preload surface before any app script runs: `installElectronApiStub` is
 * passed to page.addInitScript and runs in the page. It is serialized, so it must stay
 * self-contained (no imports, no closure over module scope). The same holds for
 * `installCanonicalDevices` and `installSweepPage` below.
 *
 * Deterministic transcription: transcribeAudio answers according to `window.__omsatSmoke.mode`,
 * which the spec flips between phases:
 *   'draft'  -> { text: draftText }         (the live draft preview while recording)
 *   'commit' -> { text: commitText }        (a committed window, including the final one on stop)
 *   'error'  -> { error, code }             (a worker failure: a persistent error toast)
 *   'hang'   -> a promise that settles only when the spec calls __omsatSmoke.release()
 *               (with commitText): the recorder stays in its processing state meanwhile.
 *
 * Main-process events: `__omsatSmoke.emit(channel, payload)` delivers a payload to the
 * renderer's `electronAPI.on(channel, ...)` listeners (backend-status, backend-progress), as
 * the preload does for real IPC events; getBackendInfo then reports the emitted status, as
 * main's cached payload does.
 */
export interface SmokeConfig {
  /** What getBackendInfo reports at startup: 'ready' (default), 'error', or 'loading'
   * (the engine still starting; the spec drives it on with emit()). */
  backend: 'ready' | 'error' | 'loading';
  mode: 'draft' | 'commit' | 'error' | 'hang';
  draftText: string;
  commitText: string;
  corrections: Record<string, string>;
  /** setAlwaysOnTop answers with an IPC failure (the window-pin info toast). */
  pinFails?: boolean;
  /** getVocabularyTerms answers with an IPC failure (the training-panel error banner). */
  vocabularyFails?: boolean;
}

export const DEFAULT_SMOKE_CONFIG: SmokeConfig = {
  backend: 'ready',
  mode: 'draft',
  draftText: 'Findings: the lungs are clear without focal',
  commitText: 'Findings: the lungs are clear without focal consolidation.',
  corrections: { 'new monia': 'pneumonia', 'plural fusion': 'pleural effusion' },
};

export function installElectronApiStub(config: SmokeConfig): void {
  const pending: Array<(value: { text: string }) => void> = [];
  const listeners: Record<string, Array<(...args: unknown[]) => void>> = {};
  const ready = config.backend === 'ready';
  const readyStages = { vad: 'missing', abbreviations: 'disabled', spelling: 'disabled' } as const;
  const info = {
    runtime: 'ONNX Runtime 1.20 (CPU)',
    device: 'CPU',
    model: 'MedASR CTC (smoke stub)',
    ready,
    stages: ready ? readyStages : undefined,
    status: ready ? 'ready' : config.backend === 'error' ? 'error' : 'initializing',
    message: ready ? 'Ready' : config.backend === 'error' ? 'Model files failed verification (smoke stub)' : 'Starting engine',
  };
  const state = {
    ...config,
    calls: [] as Array<{ bytes: number; mode: string }>,
    pendingCount: () => pending.length,
    release: () => {
      for (const resolve of pending.splice(0)) resolve({ text: state.commitText });
    },
    emit: (channel: string, payload: unknown) => {
      if (channel === 'backend-status') {
        const p = payload as { status: string; message: string };
        info.ready = p.status === 'ready';
        info.stages = info.ready ? readyStages : undefined;
        info.status = p.status;
        info.message = p.message;
      }
      for (const l of [...(listeners[channel] || [])]) l({}, payload);
    },
  };
  (window as unknown as Record<string, unknown>).__omsatSmoke = state;
  (window as unknown as Record<string, unknown>).electronAPI = {
    startRecording: async () => undefined,
    stopRecording: async () => ({ success: true }),
    getBackendInfo: async () => ({ ...info }),
    transcribeAudio: async (audio: Uint8Array) => {
      state.calls.push({ bytes: audio?.byteLength ?? 0, mode: state.mode });
      if (state.mode === 'draft') return { text: state.draftText };
      if (state.mode === 'error') {
        return { error: 'Inference worker exited unexpectedly', code: 'WORKER_CRASHED' };
      }
      if (state.mode === 'hang') return new Promise((resolve) => pending.push(resolve));
      return { text: state.commitText };
    },
    getVocabularyTerms: async () =>
      state.vocabularyFails ? { error: 'Vocabulary store unreadable (smoke stub)' } : { corrections: { ...state.corrections } },
    addVocabularyTerm: async (spoken: string, correct: string) => {
      state.corrections[spoken] = correct;
    },
    deleteVocabularyTerm: async (spoken: string) => {
      delete state.corrections[spoken];
      return true;
    },
    restartBackend: async () => ({ success: true }),
    setAlwaysOnTop: async () => (state.pinFails ? { error: 'Window manager refused (smoke stub)' } : { success: true }),
    on: (channel: string, cb: (...args: unknown[]) => void) => {
      (listeners[channel] ||= []).push(cb);
      return () => {
        listeners[channel] = (listeners[channel] || []).filter((l) => l !== cb);
      };
    },
  };
}

/** The canonical microphone list the sweep shows (issue #65, AC8). */
export interface CanonicalDevice {
  deviceId: string;
  label: string;
}

export const CANONICAL_DEVICES: CanonicalDevice[] = [
  // 'default' is also the id Chromium's fake capture device answers to, so a recording with
  // the auto-selected device opens the real (fake-media) stream.
  { deviceId: 'default', label: 'Default - Dictation Microphone (sweep stub)' },
  { deviceId: 'sweep-usb-headset', label: 'USB Headset Microphone (sweep stub)' },
  { deviceId: 'sweep-array', label: 'Microphone Array (sweep stub)' },
];

/**
 * Replaces navigator.mediaDevices.enumerateDevices with the canonical list (audio inputs only),
 * so the Settings device dropdown and its auto-selection do not depend on the machine.
 * getUserMedia stays real (Chromium's fake device; the media flags are launch-wide in the
 * config because useAudioDevices calls it at mount).
 */
export function installCanonicalDevices(devices: CanonicalDevice[]): void {
  const md = navigator.mediaDevices;
  if (!md) return;
  const list = devices.map((d) => ({ deviceId: d.deviceId, groupId: `group-${d.deviceId}`, kind: 'audioinput', label: d.label }));
  Object.defineProperty(md, 'enumerateDevices', {
    configurable: true,
    value: async () => list.map((d) => ({ ...d, toJSON: () => ({ ...d }) })),
  });
}

/**
 * Per-page sweep setup, before any app script: the persisted theme preference (read by the
 * real theme-bootstrap.js) and, when `freeze` is set, the data-visual-freeze seam. An init
 * script runs again on every navigation, so an absent `theme` leaves storage untouched: a
 * reload then sees what the app itself persisted.
 */
export function installSweepPage(opts: { themeKey: string; theme?: string | null; freeze: boolean }): void {
  try {
    if (opts.theme === undefined) {
      /* keep whatever is stored */
    } else if (opts.theme === null) window.localStorage.removeItem(opts.themeKey);
    else window.localStorage.setItem(opts.themeKey, opts.theme);
  } catch {
    /* storage unavailable: the bootstrap falls back to dark, which the spec then detects */
  }
  if (!opts.freeze) return;
  // An init script can run before the parser has created <html>: mark it as soon as it exists
  // (the observer's microtask runs before the first <head> script executes).
  const mark = (): boolean => {
    if (!document.documentElement) return false;
    document.documentElement.setAttribute('data-visual-freeze', '');
    return true;
  };
  if (!mark()) {
    const observer = new MutationObserver(() => {
      if (mark()) observer.disconnect();
    });
    observer.observe(document, { childList: true });
  }
}
