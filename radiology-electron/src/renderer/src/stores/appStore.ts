import { create } from 'zustand';
import { persist } from 'zustand/middleware';

interface BackendInfo {
  runtime: string;
  device: string;
  model: string;
  ready: boolean;
}

interface AppState {
  transcript: string;
  isRecording: boolean;
  isProcessingChunk: boolean;
  settingsOpen: boolean;
  helpOpen: boolean;
  trainingModeEnabled: boolean;
  selectedDevice: string | null;
  alwaysOnTop: boolean;
  backendInfo: BackendInfo | null;
  backendReady: boolean;
  backendStatus: { state: string; message: string };

  // Actions
  setTranscript: (text: string) => void;
  appendTranscript: (text: string) => void;
  setRecording: (recording: boolean) => void;
  setProcessingChunk: (processing: boolean) => void;
  setSettingsOpen: (open: boolean) => void;
  setHelpOpen: (open: boolean) => void;
  setTrainingModeEnabled: (enabled: boolean) => void;
  setSelectedDevice: (deviceId: string | null) => void;
  setAlwaysOnTop: (enabled: boolean) => void;
  setBackendInfo: (info: BackendInfo | null) => void;
  setBackendReady: (ready: boolean) => void;
  setBackendStatus: (status: { state: string; message: string }) => void;
}

export const useAppStore = create<AppState>()(
  persist(
    (set) => ({
      transcript: '',
      isRecording: false,
      isProcessingChunk: false,
      settingsOpen: false,
      helpOpen: false,
      trainingModeEnabled: false,
      selectedDevice: null,
      alwaysOnTop: false,
      backendInfo: null,
      backendReady: false,
      backendStatus: { state: 'initializing', message: 'Initializing...' },

      setTranscript: (text) => set({ transcript: text }),
      appendTranscript: (text) => set((state) => ({ transcript: state.transcript + text })),
      setRecording: (recording) => set({ isRecording: recording }),
      setProcessingChunk: (processing) => set({ isProcessingChunk: processing }),
      setSettingsOpen: (open) => set({ settingsOpen: open }),
      setHelpOpen: (open) => set({ helpOpen: open }),
      setTrainingModeEnabled: (enabled) => set({ trainingModeEnabled: enabled }),
      setSelectedDevice: (deviceId) => set({ selectedDevice: deviceId }),
      setAlwaysOnTop: (enabled) => set({ alwaysOnTop: enabled }),
      setBackendInfo: (info) => set({ backendInfo: info }),
      setBackendReady: (ready) => set({ backendReady: ready }),
      setBackendStatus: (status) => set({ backendStatus: status }),
    }),
    {
      name: 'omsat-c-storage',
      version: 1,
      // Allowlist rehydration (issue #17): only the two legitimate preferences
      // survive a migration from an older blob; anything else an older
      // persisted payload may carry is dropped here rather than merged back
      // into state.
      migrate: (persisted) => {
        const legacy = (persisted ?? {}) as {
          selectedDevice?: string | null;
          alwaysOnTop?: boolean;
        };
        return {
          selectedDevice: typeof legacy.selectedDevice === 'string' ? legacy.selectedDevice : null,
          alwaysOnTop: legacy.alwaysOnTop === true,
        };
      },
      partialize: (state) => ({
        selectedDevice: state.selectedDevice,
        alwaysOnTop: state.alwaysOnTop,
        // Don't persist transcript, recording state, or transient UI state
      }),
    }
  )
);
