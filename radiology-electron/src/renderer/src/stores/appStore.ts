import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { isTranscriptComposing, settleTranscriptCompositions } from '../lib/transcriptComposition';
import { joinTranscript } from '../lib/transcriptJoin';

interface BackendInfo {
  runtime: string;
  device: string;
  model: string;
  ready: boolean;
  stages?: import("../../../shared/backend").BackendStages;
}

export type RecordingStatus = 'idle' | 'starting' | 'recording' | 'stopping';

export interface HandoffReview {
  sessionEpoch: number;
  outcome: 'unreviewed' | 'ready' | 'quiet' | 'empty' | 'incomplete';
  losses: Record<string, string>;
}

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

interface DiscardRequest {
  token: number;
  transcriptRevision: number;
  sessionEpoch: number;
  closeRequestId: number | null;
  expiresAt: number;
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
  transcriptRevision: number;
  handoffReview: HandoffReview;
  discardRequest: DiscardRequest | null;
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
  requestStopRecording: () => boolean;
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
  requestClear: () => void;
  requestDiscard: (closeRequestId?: number) => number | null;
  confirmNewSession: (token: number) => boolean;
  isDiscardCurrent: (token: number) => boolean;
  cancelDiscard: (token?: number) => void;
}

function captureOwnsControls(state: Pick<AppState, 'isRecording' | 'recordingStatus'>) {
  return state.isRecording || state.recordingStatus !== 'idle';
}

// In-flight toggle latch: checked FIRST by requestRecordToggle, taken when a
// toggle is admitted, held until the recorder's terminal writer runs, and
// released on failure as well as success (issue #18 plan, critic R2-NF5).
// Module-level so concurrent callers in one page share it; the recorder owns
// the release points.
let toggleInFlight = false;

let discardTimer: ReturnType<typeof setTimeout> | undefined;
let discardGeneration = 0;
const DISCARD_CONFIRMATION_MS = 25_000;

function invalidateDiscard() {
  clearTimeout(discardTimer);
  discardTimer = undefined;
  return { discardRequest: null, clearArmed: false } as const;
}

type TranscriptAppendListener = (text: string, sessionEpoch: number) => void;
const transcriptAppendListeners = new Set<TranscriptAppendListener>();

/** Observe each original speech chunk, including a chunk that joins to a no-op. */
export function subscribeTranscriptAppends(listener: TranscriptAppendListener): () => void {
  transcriptAppendListeners.add(listener);
  return () => transcriptAppendListeners.delete(listener);
}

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
      transcriptRevision: 0,
      handoffReview: { sessionEpoch: 0, outcome: 'unreviewed', losses: {} },
      discardRequest: null,
      clearArmed: false,

      // Manual transcript edits flow through here too: wiping the transcript
      // by hand IS a session clear, so the epoch bumps on the transition to
      // empty and in-flight chunk results are dropped (issue #18 review
      // finding 6 — AC9's "every transcript clear bumps the epoch").
      setTranscript: (text) =>
        set((state) => text === state.transcript ? state : ({
          ...invalidateDiscard(),
          transcriptRevision: state.transcriptRevision + 1,
          transcript: text,
          draftText: text === '' && state.transcript !== '' ? '' : state.draftText,
          sessionEpoch:
            text === '' && state.transcript !== '' ? state.sessionEpoch + 1 : state.sessionEpoch,
          handoffReview: text === '' && state.transcript !== ''
            ? { sessionEpoch: state.sessionEpoch + 1, outcome: 'unreviewed', losses: {} }
            : state.handoffReview,
        })),
      // One space between word chunks; none before a chunk that opens with
      // punctuation or a line break rendered from a spoken command.
      appendTranscript: (text) => {
        const sessionEpoch = get().sessionEpoch;
        set((state) => {
          const transcript = joinTranscript(state.transcript, text);
          if (transcript === state.transcript) return state;
          return { ...invalidateDiscard(), transcript, transcriptRevision: state.transcriptRevision + 1 };
        });
        for (const listener of transcriptAppendListeners) listener(text, sessionEpoch);
      },
      setDraftText: (text) =>
        set((state) => text === state.draftText ? state : ({ ...invalidateDiscard(), draftText: text })),
      // Legacy combined writer, kept for callers/tests that only know the
      // boolean: terminal states of the FSM in one write. This is ALSO the
      // toggle latch's release point — every start/stop path (success or
      // failure) terminates here (issue #18 plan, critic R2-NF5).
      setRecording: (recording) => {
        toggleInFlight = false;
        const recordingStatus = recording ? 'recording' : 'idle';
        set((state) => state.isRecording === recording && state.recordingStatus === recordingStatus
          ? state : ({ ...invalidateDiscard(), isRecording: recording, recordingStatus }));
      },
      setRecordingStatus: (status) =>
        set((state) => state.recordingStatus === status ? state : ({ ...invalidateDiscard(), recordingStatus: status })),
      requestRecordToggle: () => {
        // Latch first: a second toggle while a request is in flight is a
        // no-op regardless of state (issue #18, F-056/PRR-004).
        if (toggleInFlight) return null;
        // Reconcile a stale cross-write (isRecording=false with a non-idle
        // status left by an out-of-band store write) — only safe here
        // because the latch is already known false.
        const recording = get().isRecording;
        toggleInFlight = true;
        set({ ...invalidateDiscard(), recordingStatus: recording ? 'stopping' : 'starting' });
        return recording ? 'stop' : 'start';
      },
      requestStopRecording: () => {
        const state = get();
        if (!state.isRecording || state.recordingStatus !== 'recording' || toggleInFlight) return false;
        return get().requestRecordToggle() === 'stop';
      },
      setProcessingChunk: (processing) =>
        set((state) => state.isProcessingChunk === processing ? state : ({ ...invalidateDiscard(), isProcessingChunk: processing })),
      setSettingsOpen: (open) =>
        set((state) => state.settingsOpen === open || (open && captureOwnsControls(state))
          ? state : ({ ...invalidateDiscard(), settingsOpen: open })),
      setHelpOpen: (open) =>
        set((state) => state.helpOpen === open || (open && captureOwnsControls(state))
          ? state : ({ ...invalidateDiscard(), helpOpen: open })),
      setTrainingModeEnabled: (enabled) => {
        const state = get();
        if (state.trainingModeEnabled === enabled || (enabled && captureOwnsControls(state))) return;
        settleTranscriptCompositions();
        if (isTranscriptComposing()) return;
        set({ ...invalidateDiscard(), trainingModeEnabled: enabled });
      },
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
          ...invalidateDiscard(),
          transcript: '',
          draftText: '',
          transcriptRevision: state.transcriptRevision + 1,
          sessionEpoch: state.sessionEpoch + 1,
          handoffReview: { sessionEpoch: state.sessionEpoch + 1, outcome: 'unreviewed', losses: {} },
        })),
      requestClear: () => { get().requestDiscard(); },
      requestDiscard: (closeRequestId) => {
        const state = get();
        if (closeRequestId === undefined &&
            (!state.transcript || state.trainingModeEnabled || state.settingsOpen || state.helpOpen ||
              state.discardRequest?.closeRequestId != null)) return null;
        invalidateDiscard();
        const token = ++discardGeneration;
        const discardRequest = {
          token,
          transcriptRevision: state.transcriptRevision,
          sessionEpoch: state.sessionEpoch,
          closeRequestId: closeRequestId ?? null,
          expiresAt: Date.now() + DISCARD_CONFIRMATION_MS,
        };
        discardTimer = setTimeout(() => get().cancelDiscard(token), DISCARD_CONFIRMATION_MS);
        set({ discardRequest, clearArmed: true });
        return token;
      },
      isDiscardCurrent: (token) => {
        const { discardRequest, transcriptRevision, sessionEpoch } = get();
        return discardRequest?.token === token &&
          discardRequest.transcriptRevision === transcriptRevision &&
          discardRequest.sessionEpoch === sessionEpoch && Date.now() < discardRequest.expiresAt;
      },
      cancelDiscard: (token) => {
        const { discardRequest } = get();
        if (discardRequest && (token === undefined || discardRequest.token === token)) {
          set(invalidateDiscard());
        }
      },
      confirmNewSession: (token) => {
        if (!get().isDiscardCurrent(token) || get().discardRequest?.closeRequestId !== null) return false;
        get().clearSession();
        return true;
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
