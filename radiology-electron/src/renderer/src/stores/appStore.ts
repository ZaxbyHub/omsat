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
  settingsOpen: boolean;
  trainingModeEnabled: boolean;
  selectedDevice: string | null;
  decodingMode: 'greedy' | 'beam_search';
  backendInfo: BackendInfo | null;
  backendReady: boolean;
  backendStatus: { state: string; message: string };
  
  // Actions
  setTranscript: (text: string) => void;
  appendTranscript: (text: string) => void;
  setRecording: (recording: boolean) => void;
  setSettingsOpen: (open: boolean) => void;
  setTrainingModeEnabled: (enabled: boolean) => void;
  setSelectedDevice: (deviceId: string | null) => void;
  setDecodingMode: (mode: 'greedy' | 'beam_search') => void;
  setBackendInfo: (info: BackendInfo | null) => void;
  setBackendReady: (ready: boolean) => void;
  setBackendStatus: (status: { state: string; message: string }) => void;
}

export const useAppStore = create<AppState>()(
  persist(
    (set) => ({
      transcript: '',
      isRecording: false,
      settingsOpen: false,
      trainingModeEnabled: false,
      selectedDevice: null,
      decodingMode: 'greedy',
      backendInfo: null,
      backendReady: false,
      backendStatus: { state: 'initializing', message: 'Initializing...' },

      setTranscript: (text) => set({ transcript: text }),
      appendTranscript: (text) => set((state) => ({ transcript: state.transcript + text })),
      setRecording: (recording) => set({ isRecording: recording }),
      setSettingsOpen: (open) => set({ settingsOpen: open }),
      setTrainingModeEnabled: (enabled) => set({ trainingModeEnabled: enabled }),
      setSelectedDevice: (deviceId) => set({ selectedDevice: deviceId }),
      setDecodingMode: (mode) => set({ decodingMode: mode }),
      setBackendInfo: (info) => set({ backendInfo: info }),
      setBackendReady: (ready) => set({ backendReady: ready }),
      setBackendStatus: (status) => set({ backendStatus: status }),
    }),
    {
      name: 'omsat-c-storage',
      partialize: (state) => ({ 
        selectedDevice: state.selectedDevice,
        decodingMode: state.decodingMode,
        // Don't persist transcript or recording state
      }),
    }
  )
);
