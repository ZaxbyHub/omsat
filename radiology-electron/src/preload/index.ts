import { contextBridge, ipcRenderer, IpcRendererEvent } from 'electron'

interface AudioDevice {
  deviceId: string
  label: string
  kind: MediaDeviceKind
}

interface BackendInfo {
  runtime: string
  device: string
  model: string
  ready: boolean
  status: string
  message: string
}

// Worker protocol v2 (issue #12): transcription results/errors arrive as the
// payload of a correlated {"id","type","result","v":1} envelope over the
// worker's stdio; main unwraps them before this IPC surface sees them.
interface InferenceResult {
  text?: string
  confidence?: number | null
  latency_ms?: number
  error?: string
  code?: string
  error_type?: string
}

// Custom API structure
const api = {
  getAudioDevices: (): Promise<AudioDevice[]> => {
    // In Electron, we can use navigator.mediaDevices in renderer directly
    // This method is kept for API compatibility if needed, or can be removed
    // But since the frontend hooks use navigator, this might be unused.
    return Promise.resolve([])
  },

  startRecording: (): Promise<void> => ipcRenderer.invoke('omsat:startRecording'),

  stopRecording: (): Promise<string> => ipcRenderer.invoke('omsat:stopRecording'),

  getBackendInfo: (): Promise<BackendInfo> => ipcRenderer.invoke('omsat:getBackendInfo'),

  transcribeAudio: (audioBuffer: Uint8Array): Promise<InferenceResult> =>
    ipcRenderer.invoke('omsat:transcribeAudio', audioBuffer),

  addVocabularyTerm: (spoken: string, correct: string): Promise<void> =>
    ipcRenderer.invoke('omsat:addVocabularyTerm', spoken, correct),

  deleteVocabularyTerm: (spoken: string): Promise<void> =>
    ipcRenderer.invoke('omsat:deleteVocabularyTerm', spoken),

  getVocabularyTerms: (): Promise<any> => ipcRenderer.invoke('omsat:getVocabularyTerms'),

  clearTranscript: (): Promise<void> => ipcRenderer.invoke('omsat:clearTranscript'),

  restartBackend: (): Promise<void> => ipcRenderer.invoke('omsat:restartBackend'),

  setAlwaysOnTop: (enabled: boolean): Promise<void> => ipcRenderer.invoke('omsat:setAlwaysOnTop', enabled),

  // Event listeners
  on: (channel: string, callback: (event: IpcRendererEvent, ...args: any[]) => void): void => {
    const validChannels = ['audio-level', 'transcription-chunk', 'recording-state', 'backend-status', 'backend-progress']
    if (validChannels.includes(channel)) {
      ipcRenderer.on(channel, callback)
    }
  },
  
  off: (channel: string, callback: (event: IpcRendererEvent, ...args: any[]) => void): void => {
    const validChannels = ['audio-level', 'transcription-chunk', 'recording-state', 'backend-status', 'backend-progress']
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
