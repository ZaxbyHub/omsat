/**
 * OMSAT-C Electron API Type Definitions
 *
 * Single source of truth for the renderer-facing IPC surface (issue #14):
 * these interfaces describe what the main-process handlers ACTUALLY return,
 * and src/preload/index.ts imports its types from here instead of
 * redeclaring them. All API methods are namespaced with the 'omsat:'
 * prefix for channel isolation and security.
 *
 * The static registry contract (src/main/__tests__/ipc-registry.test.ts)
 * cross-checks this file against the preload bridge, the ValidIpcNamespaces
 * registry, and API.md — keep the four layers in lockstep.
 */

/**
 * Backend information response
 */
export interface BackendInfo {
  runtime: string
  device: string
  model: string
  ready: boolean
  status: string
  message: string
}

/**
 * Transcription result (worker protocol v2, issue #12): errors carry the
 * structured code/error_type the worker envelope provides.
 */
export interface InferenceResult {
  text?: string
  confidence?: number | null
  latency_ms?: number
  error?: string
  code?: string
  error_type?: string
}

/**
 * Vocabulary data structure
 */
export interface VocabularyData {
  version?: string
  corrections?: Record<string, string>
  error?: string
}

/**
 * Backend status response
 */
export interface BackendStatus {
  status: 'ready' | 'loading' | 'stopped'
  ready: boolean
  running: boolean
}

/**
 * Progress update event
 */
export interface ProgressUpdate {
  percent: number
  message: string
}

/**
 * Electron API interface
 *
 * Exposes all Electron IPC channels through contextBridge.
 * All methods are typed with proper return types and validation.
 */
export interface ElectronAPI {
  // --- Audio Recording ---

  /**
   * Start audio recording
   */
  startRecording(): Promise<void>

  /**
   * Stop audio recording. The main-side handler is a deliberate no-op that
   * keeps the worker running; it acknowledges with a success flag.
   */
  stopRecording(): Promise<{ success: boolean }>

  // --- Backend Control ---

  /**
   * Pin or unpin the window above all other windows
   * @param enabled - true to keep on top, false to restore normal z-order
   */
  setAlwaysOnTop(enabled: boolean): Promise<{ success: boolean }>

  /**
   * Manually restart the Python worker process
   *
   * Use this for:
   * - Recovery from worker errors
   * - After model updates to trigger warmup recreation
   * - Manual recovery via UI Retry button
   *
   * Returns a Promise that resolves when the backend restarts.
   * The backend may still be loading after this call completes.
   *
   * @returns Promise<{ success: boolean }>
   * @example
   * ```typescript
   * try {
   *   await window.electronAPI.restartBackend();
   *   console.log('Backend restarted successfully');
   * } catch (error) {
   *   console.error('Failed to restart backend:', error);
   * }
   * ```
   */
  restartBackend(): Promise<{ success: boolean }>

  /**
   * Get backend information
   * @returns BackendInfo with runtime, device, model, readiness, and cached status
   */
  getBackendInfo(): Promise<BackendInfo>

  /**
   * Get current backend status
   * @returns BackendStatus with status, ready, and running flags
   */
  getBackendStatus(): Promise<BackendStatus>

  // --- Transcription ---

  /**
   * Transcribe audio buffer
   * @param audioBuffer - WAV-formatted audio as Uint8Array
   * @returns Transcription result with text, confidence, latency, or error
   *
   * @example
   * ```typescript
   * const result = await window.electronAPI.transcribeAudio(audioBuffer);
   * if (result.text) {
   *   console.log(`Transcribed: ${result.text}`);
   * } else if (result.error) {
   *   console.error(`Error: ${result.error}`);
   * }
   * ```
   */
  transcribeAudio(audioBuffer: Uint8Array): Promise<InferenceResult>

  // --- Vocabulary Management ---

  /**
   * Add a vocabulary correction
   * @param spoken - The wrong term (as transcribed)
   * @param correct - The correct medical term
   * @example
   * ```typescript
   * await window.electronAPI.addVocabularyTerm('cadiac', 'cardiac');
   * ```
   */
  addVocabularyTerm(spoken: string, correct: string): Promise<void>

  /**
   * Delete a vocabulary correction
   * @param spoken - The wrong term to remove
   */
  deleteVocabularyTerm(spoken: string): Promise<void>

  /**
   * Get all vocabulary corrections (served live: an add/delete is visible
   * to the next call without a restart)
   * @returns Vocabulary data with corrections dictionary
   */
  getVocabularyTerms(): Promise<VocabularyData>

  /**
   * Clear current transcription session
   */
  clearTranscript(): Promise<void>

  // --- Event Listeners ---

  /**
   * Register an event listener
   * @param channel - Event channel name
   * @param callback - Callback function receiving event and data
   * @returns An unsubscribe function that removes the listener
   *
   * Valid channels (the only ones the main process emits):
   * - 'backend-status' - Backend status updates ('ready' | 'loading' | 'stopped')
   * - 'backend-progress' - Progress updates with percent and message
   *
   * @example
   * ```typescript
   * const unsubscribe = window.electronAPI.on('backend-progress', (event, data) => {
   *   console.log(`Progress: ${data.percent}% - ${data.message}`);
   * });
   * // Later:
   * unsubscribe();
   * ```
   */
  on(channel: string, callback: (event: any, ...args: any[]) => void): () => void

  /**
   * Remove an event listener
   * @param channel - Event channel name
   * @param callback - Previously registered callback function
   */
  off(channel: string, callback: (event: any, ...args: any[]) => void): void
}

// Type definition for global window object
declare global {
  interface Window {
    electronAPI: ElectronAPI
  }
}

export {}
