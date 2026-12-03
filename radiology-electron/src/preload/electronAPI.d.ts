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
  /** Windowed requests: the window's last kept unit (normalized key, start
   * in the window's seconds). */
  tail?: { text: string; start_s: number }
}

/**
 * Overlapping-window keep range (mirrors src/shared/keep-range.ts): the span,
 * in seconds from the start of the sent window, whose words the request owns.
 * `keepToS: null` means to the end of the window.
 */
export interface KeepRange {
  keepFromS: number
  keepToS: number | null
  /** The previous window's last kept unit (worker key; start in this
   * window's seconds), for the seam dedupe. */
  prevTail?: { text: string; startS: number }
}

/**
 * IPC failure envelope (issue #18, F-057): main-process handlers resolve
 * failures as payloads — never rejections — so the renderer must check every
 * `IpcResult`-typed value with the `isIpcFailure` guard
 * (src/renderer/src/lib/ipcResult.ts) before trusting it. A `catch` block
 * cannot see these failures.
 */
export interface IpcFailure {
  error: string
  code?: string
  message?: string
}

/**
 * Result of an IPC call whose failure mode is a resolved payload, not a
 * rejected promise. `T` is the success shape (which may itself carry optional
 * error fields, e.g. VocabularyData).
 */
export type IpcResult<T> = T | IpcFailure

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
  percent: number | null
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
   * @returns `{ success: boolean }` on acceptance, or an IpcFailure envelope
   * (validation failure / unauthorized sender) — check with isIpcFailure
   * before treating the flag as applied (issue #18, F-057).
   */
  setAlwaysOnTop(enabled: boolean): Promise<IpcResult<{ success: boolean }>>

  /**
   * Restart the Python worker process
   *
   * Use this for:
   * - Recovery from worker errors
   * - After model updates to trigger warmup recreation
   * - Manual recovery via UI Retry button
   *
   * @returns `{ success: boolean }` on acceptance, or an IpcFailure envelope
   * from the error boundary — check with isIpcFailure before treating the
   * restart as accepted (issue #18, F-057). The backend may still be loading
   * after this call completes.
   */
  restartBackend(): Promise<IpcResult<{ success: boolean }>>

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
   * const result = await window.electronAPI.transcribeAudio(audioBuffer, { keepFromS: 0, keepToS: null });
   * if (result.text) {
   *   console.log(`Transcribed: ${result.text}`);
   * } else if (result.error) {
   *   console.error(`Error: ${result.error}`);
   * }
   * ```
   */
  transcribeAudio(audioBuffer: Uint8Array, keepRange: KeepRange): Promise<InferenceResult>

  // --- Vocabulary Management ---

  /**
   * Add a vocabulary correction
   * @param spoken - The wrong term (as transcribed)
   * @param correct - The correct medical term
   * @returns `true` on success, or an IpcFailure envelope — check with
   * isIpcFailure before treating the save as applied (issue #18, F-057).
   * @example
   * ```typescript
   * const result = await window.electronAPI.addVocabularyTerm('cadiac', 'cardiac');
   * if (isIpcFailure(result)) {
   *   console.error(`Save failed: ${result.error}`);
   * }
   * ```
   */
  addVocabularyTerm(spoken: string, correct: string): Promise<IpcResult<true>>

  /**
   * Delete a vocabulary correction
   * @param spoken - The wrong term to remove
   * @returns `true` when deleted, `false` when the term was not found, or an
   * IpcFailure envelope — check with isIpcFailure first, then the boolean
   * (issue #18, F-057).
   */
  deleteVocabularyTerm(spoken: string): Promise<IpcResult<boolean>>

  /**
   * Get all vocabulary corrections (served live: an add/delete is visible
   * to the next call without a restart)
   * @returns Vocabulary data with corrections dictionary, or an IpcFailure
   * envelope / a VocabularyData carrying `error` — check `error` (the
   * success shape's own failure field) before trusting `corrections`
   * (issue #18, F-057).
   */
  getVocabularyTerms(): Promise<IpcResult<VocabularyData>>

  /**
   * Clear current transcription session
   *
   * @deprecated DEAD SURFACE (issue #18, F-076): the main-side handler is a
   * no-op and no renderer code invokes this. The renderer clears the
   * transcript locally (store `clearSession`). Removal from the preload
   * bridge and the main handler registry is owned by the J workstream
   * (shared-file rule for src/main/index.ts, tracker #26).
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
