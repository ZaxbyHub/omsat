import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { joinTranscript } from '../lib/transcriptJoin';

interface BackendInfo {
  runtime: string;
  device: string;
  model: string;
  ready: boolean;
}

export type RecordingStatus = 'idle' | 'starting' | 'recording' | 'stopping';

export interface RecorderNotice {
  // 'dropped': a window's audio was given up (backend stayed busy), so dictated
  // speech is missing from the transcript (issue #64: shown as an error).
  kind: 'busy' | 'dropped' | 'silence' | 'disconnected' | 'info';
  text: string;
}

export interface BackendProgress {
  percent: number | null;
  message: string;
}

interface AppState {
  transcript: string;
  // Live draft of the audio since the last committed window: shown greyed
  // under the transcript, never part of it, replaced when the window commits.
  draftText: string;
  // Authoritative recording truth. `recordingStatus` carries the finer
  // starting/stopping states for the UI; BOTH are written by the same
  // writers (issue #18, F-055/F-056 — a single source of truth for
  // "is a live stream active").
  isRecording: boolean;
  recordingStatus: RecordingStatus;
  isProcessingChunk: boolean;
  settingsOpen: boolean;
  helpOpen: boolean;
  trainingModeEnabled: boolean;
  selectedDevice: string | null;
  alwaysOnTop: boolean;
  // High-pass filter cutoff in Hz applied to the mic input before encode
  // (issue #18, LOW-17 — was a hardcoded literal).
  highpassHz: number;
  backendInfo: BackendInfo | null;
  backendReady: boolean;
  backendStatus: { state: string; message: string };
  backendProgress: BackendProgress | null;
  // Recorder feedback channel (issue #18, F-058/F-059/F-072): chunk drops
  // and lifecycle events surface here instead of vanishing silently.
  recorderNotice: RecorderNotice | null;
  // Session epoch (issue #18, F-061): bumped on every clear; the recorder
  // drops chunk results whose IPC resolved after the bump.
  sessionEpoch: number;
  // Two-step arm shared by the New Session button and Escape (issue #18,
  // F-061b): first request arms, a second within the window clears. Fresh
  // mounts always start disarmed (TranscriptionPanel disarm-on-mount).
  clearArmed: boolean;

  // Actions
  setTranscript: (text: string) => void;
  appendTranscript: (text: string) => void;
  setDraftText: (text: string) => void;
  setRecording: (recording: boolean) => void;
  setRecordingStatus: (status: RecordingStatus) => void;
  /** Store-level toggle decision (issue #18, F-056): rejects re-entry while
   * a request is in flight and returns which direction the caller must
   * drive, or null when the request is rejected. The in-flight latch is
   * released by the recorder's terminal writers (setRecording). */
  requestRecordToggle: () => 'start' | 'stop' | null;
  setProcessingChunk: (processing: boolean) => void;
  setSettingsOpen: (open: boolean) => void;
  setHelpOpen: (open: boolean) => void;
  setTrainingModeEnabled: (enabled: boolean) => void;
  setSelectedDevice: (deviceId: string | null) => void;
  setAlwaysOnTop: (enabled: boolean) => void;
  setHighpassHz: (hz: number) => void;
  setBackendInfo: (info: BackendInfo | null) => void;
  setBackendReady: (ready: boolean) => void;
  setBackendStatus: (status: { state: string; message: string }) => void;
  setBackendProgress: (progress: BackendProgress | null) => void;
  setRecorderNotice: (notice: RecorderNotice | null) => void;
  /** Bump the epoch and clear the transcript (the only sanctioned clear). */
  clearSession: () => void;
  /** Two-step arm request shared by the button and the Escape shortcut. */
  requestClear: () => void;
}

// In-flight toggle latch: checked FIRST by requestRecordToggle, taken when a
// toggle is admitted, held until the recorder's terminal writer runs, and
// released on failure as well as success (issue #18 plan, critic R2-NF5).
// Module-level so concurrent callers in one page share it; the recorder owns
// the release points.
let toggleInFlight = false;

// Arm timer for the two-step clear; disarmed on confirm and by
// TranscriptionPanel's unmount cleanup.
let clearArmTimer: ReturnType<typeof setTimeout> | null = null;

const CLEAR_ARM_WINDOW_MS = 3000;

export const useAppStore = create<AppState>()(
  persist(
    (set, get) => ({
      transcript: '',
      draftText: '',
      isRecording: false,
      recordingStatus: 'idle',
      isProcessingChunk: false,
      settingsOpen: false,
      helpOpen: false,
      trainingModeEnabled: false,
      selectedDevice: null,
      alwaysOnTop: false,
      highpassHz: 100,
      backendInfo: null,
      backendReady: false,
      backendStatus: { state: 'initializing', message: 'Initializing...' },
      backendProgress: null,
      recorderNotice: null,
      sessionEpoch: 0,
      clearArmed: false,

      // Manual transcript edits flow through here too: wiping the transcript
      // by hand IS a session clear, so the epoch bumps on the transition to
      // empty and in-flight chunk results are dropped (issue #18 review
      // finding 6 — AC9's "every transcript clear bumps the epoch").
      setTranscript: (text) =>
        set((state) => ({
          transcript: text,
          draftText: text === '' && state.transcript !== '' ? '' : state.draftText,
          sessionEpoch:
            text === '' && state.transcript !== '' ? state.sessionEpoch + 1 : state.sessionEpoch,
        })),
      // One space between word chunks; none before a chunk that opens with
      // punctuation or a line break rendered from a spoken command.
      appendTranscript: (text) =>
        set((state) => ({ transcript: joinTranscript(state.transcript, text) })),
      setDraftText: (text) => set({ draftText: text }),
      // Legacy combined writer, kept for callers/tests that only know the
      // boolean: terminal states of the FSM in one write. This is ALSO the
      // toggle latch's release point — every start/stop path (success or
      // failure) terminates here (issue #18 plan, critic R2-NF5).
      setRecording: (recording) => {
        toggleInFlight = false;
        set({
          isRecording: recording,
          recordingStatus: recording ? 'recording' : 'idle',
        });
      },
      setRecordingStatus: (status) => set({ recordingStatus: status }),
      requestRecordToggle: () => {
        // Latch first: a second toggle while a request is in flight is a
        // no-op regardless of state (issue #18, F-056/PRR-004).
        if (toggleInFlight) return null;
        // Reconcile a stale cross-write (isRecording=false with a non-idle
        // status left by an out-of-band store write) — only safe here
        // because the latch is already known false.
        const recording = get().isRecording;
        toggleInFlight = true;
        set({ recordingStatus: recording ? 'stopping' : 'starting' });
        return recording ? 'stop' : 'start';
      },
      setProcessingChunk: (processing) => set({ isProcessingChunk: processing }),
      setSettingsOpen: (open) => set({ settingsOpen: open }),
      setHelpOpen: (open) => set({ helpOpen: open }),
      setTrainingModeEnabled: (enabled) => set({ trainingModeEnabled: enabled }),
      setSelectedDevice: (deviceId) => set({ selectedDevice: deviceId }),
      setAlwaysOnTop: (enabled) => set({ alwaysOnTop: enabled }),
      setHighpassHz: (hz) =>
        set({ highpassHz: Math.min(500, Math.max(50, Math.round(hz))) }),
      setBackendInfo: (info) => set({ backendInfo: info }),
      setBackendReady: (ready) => set({ backendReady: ready }),
      setBackendStatus: (status) => set({ backendStatus: status }),
      setBackendProgress: (progress) => set({ backendProgress: progress }),
      setRecorderNotice: (notice) => set({ recorderNotice: notice }),
      clearSession: () =>
        set((state) => ({
          transcript: '',
          draftText: '',
          sessionEpoch: state.sessionEpoch + 1,
          clearArmed: false,
        })),
      requestClear: () => {
        const state = get();
        if (!state.transcript) {
          // Nothing to clear — never arm on an empty transcript.
          if (clearArmTimer) {
            clearTimeout(clearArmTimer);
            clearArmTimer = null;
          }
          if (state.clearArmed) set({ clearArmed: false });
          return;
        }
        if (!state.clearArmed) {
          set({ clearArmed: true });
          if (clearArmTimer) clearTimeout(clearArmTimer);
          clearArmTimer = setTimeout(() => {
            clearArmTimer = null;
            set({ clearArmed: false });
          }, CLEAR_ARM_WINDOW_MS);
          return;
        }
        if (clearArmTimer) {
          clearTimeout(clearArmTimer);
          clearArmTimer = null;
        }
        get().clearSession();
      },
    }),
    {
      name: 'omsat-c-storage',
      version: 2,
      // Allowlist rehydration (issue #17; extended for highpassHz by
      // issue #18): only the legitimate preferences survive a migration
      // from an older persisted payload; everything else — including any
      // unknown legacy field — is dropped here rather than merged back
      // into state.
      migrate: (persisted, version) => {
        const legacy = (persisted ?? {}) as {
          selectedDevice?: string | null;
          alwaysOnTop?: boolean;
          highpassHz?: number;
        };
        if (version < 2) {
          return {
            selectedDevice: typeof legacy.selectedDevice === 'string' ? legacy.selectedDevice : null,
            alwaysOnTop: legacy.alwaysOnTop === true,
            highpassHz: 100,
          };
        }
        return {
          selectedDevice: typeof legacy.selectedDevice === 'string' ? legacy.selectedDevice : null,
          alwaysOnTop: legacy.alwaysOnTop === true,
          highpassHz:
            typeof legacy.highpassHz === 'number' && legacy.highpassHz >= 50 && legacy.highpassHz <= 500
              ? legacy.highpassHz
              : 100,
        };
      },
      partialize: (state) => ({
        selectedDevice: state.selectedDevice,
        alwaysOnTop: state.alwaysOnTop,
        highpassHz: state.highpassHz,
        // Don't persist transcript, recording state, or transient UI state
      }),
    }
  )
);
