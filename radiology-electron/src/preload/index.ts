import { contextBridge, ipcRenderer } from 'electron'
import type { BackendInfo, BackendStatus, InferenceResult, VocabularyData } from './electronAPI'

// Channels the main process actually emits via webContents.send (issue #14:
// the three never-emitted entries — audio-level, transcription-chunk,
// recording-state — were removed; the renderer computes audio levels locally).
const validChannels = ['backend-status', 'backend-progress']

// Custom API structure — the single bridge to the omsat:* IPC registry.
// Types come from electronAPI.d.ts, the single source of truth (issue #14).
const api = {
  startRecording: (): Promise<void> => ipcRenderer.invoke('omsat:startRecording'),

  stopRecording: (): Promise<{ success: boolean }> => ipcRenderer.invoke('omsat:stopRecording'),

  getBackendInfo: (): Promise<BackendInfo> => ipcRenderer.invoke('omsat:getBackendInfo'),

  getBackendStatus: (): Promise<BackendStatus> => ipcRenderer.invoke('omsat:getBackendStatus'),

  transcribeAudio: (audioBuffer: Uint8Array): Promise<InferenceResult> =>
    ipcRenderer.invoke('omsat:transcribeAudio', audioBuffer),

  addVocabularyTerm: (spoken: string, correct: string): Promise<void> =>
    ipcRenderer.invoke('omsat:addVocabularyTerm', spoken, correct),

  deleteVocabularyTerm: (spoken: string): Promise<void> =>
    ipcRenderer.invoke('omsat:deleteVocabularyTerm', spoken),

  getVocabularyTerms: (): Promise<VocabularyData> => ipcRenderer.invoke('omsat:getVocabularyTerms'),

  clearTranscript: (): Promise<void> => ipcRenderer.invoke('omsat:clearTranscript'),

  restartBackend: (): Promise<{ success: boolean }> => ipcRenderer.invoke('omsat:restartBackend'),

  setAlwaysOnTop: (enabled: boolean): Promise<{ success: boolean }> =>
    ipcRenderer.invoke('omsat:setAlwaysOnTop', enabled),

  // Event listeners — `on` returns a working unsubscribe closure (issue #14);
  // `off` is retained for back-compat with existing renderer call sites.
  on: (...args: unknown[]) => {
    const [channel, callback] = args as [string, (event: unknown, ...rest: unknown[]) => void]
    if (validChannels.includes(channel)) {
      ipcRenderer.on(channel, callback)
      return () => {
        ipcRenderer.removeListener(channel, callback)
      }
    }
    return () => {}
  },

  off: (...args: unknown[]) => {
    const [channel, callback] = args as [string, (event: unknown, ...rest: unknown[]) => void]
    if (validChannels.includes(channel)) {
      ipcRenderer.removeListener(channel, callback)
    }
  }
}

// Use `contextBridge` APIs to expose Electron APIs to
// renderer only if context isolation is enabled, otherwise
// just add to the DOM global.
if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electronAPI', api)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore (define in d.ts)
  window.electronAPI = api
}

// DELIBERATE TYPE ERROR (issue #22 preload-coverage proof) - branch is throwaway
const __preloadTypecheckCanary: number = 'this-is-not-a-number';
