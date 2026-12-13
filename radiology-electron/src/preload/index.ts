import { contextBridge, ipcRenderer } from 'electron'
import type { BackendInfo, InferenceResult, KeepRange, VocabularyData } from './electronAPI'

// Channels the main process actually emits via webContents.send (issue #14:
// the three never-emitted entries — audio-level, transcription-chunk,
// recording-state — were removed; the renderer computes audio levels locally).
const validChannels = ['backend-status', 'backend-progress']

// Custom API structure — the single bridge to the omsat:* IPC registry.
// Types come from electronAPI.d.ts, the single source of truth (issue #14).
const api = {
  completeWindowClose: (id: number, discard: boolean): Promise<{ success: boolean }> =>
    ipcRenderer.invoke('omsat:completeWindowClose', id, discard),

  onWindowCloseRequested: (handler: (id: number) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, id: unknown) => {
      if (Number.isSafeInteger(id)) handler(id as number);
    };
    ipcRenderer.on('window-close-requested', listener);
    return () => ipcRenderer.removeListener('window-close-requested', listener);
  },

  startRecording: (): Promise<void> => ipcRenderer.invoke('omsat:startRecording'),

  stopRecording: (): Promise<{ success: boolean }> => ipcRenderer.invoke('omsat:stopRecording'),

  getBackendInfo: (): Promise<BackendInfo> => ipcRenderer.invoke('omsat:getBackendInfo'),

  transcribeAudio: (audioBuffer: Uint8Array, keepRange: KeepRange): Promise<InferenceResult> =>
    ipcRenderer.invoke('omsat:transcribeAudio', audioBuffer, keepRange),

  addVocabularyTerm: (spoken: string, correct: string): Promise<void> =>
    ipcRenderer.invoke('omsat:addVocabularyTerm', spoken, correct),

  deleteVocabularyTerm: (spoken: string): Promise<void> =>
    ipcRenderer.invoke('omsat:deleteVocabularyTerm', spoken),

  getVocabularyTerms: (): Promise<VocabularyData> => ipcRenderer.invoke('omsat:getVocabularyTerms'),

  restartBackend: (): Promise<{ success: boolean }> => ipcRenderer.invoke('omsat:restartBackend'),

  setAlwaysOnTop: (enabled: boolean): Promise<{ success: boolean }> =>
    ipcRenderer.invoke('omsat:setAlwaysOnTop', enabled),

  // Event listeners — `on` returns a working unsubscribe closure (issue #14).
  // There is deliberately no `off`: a renderer callback crosses contextBridge
  // as a fresh proxy on every call, so removeListener(channel, callback) in a
  // separate call never matches the registered one (issue #74). Callers must
  // keep and invoke the unsubscribe that `on` returns.
  on: (...args: unknown[]) => {
    const [channel, callback] = args as [string, (event: unknown, ...rest: unknown[]) => void]
    if (validChannels.includes(channel)) {
      ipcRenderer.on(channel, callback)
      return () => {
        ipcRenderer.removeListener(channel, callback)
      }
    }
    return () => {}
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
