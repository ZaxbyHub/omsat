/**
 * OMSAT-C Electron API Type Definitions
 *
 * This file defines the TypeScript interfaces for the Electron IPC API
 * exposed via window.electronAPI. All API methods are namespaced with
 * the 'omsat:' prefix for channel isolation and security.
 */

/**
 * Audio device information
 */
export interface AudioDevice {
  deviceId: string
  label: string
  kind: MediaDeviceKind
}

/**
 * Backend information response
 */
export interface BackendInfo {
  runtime: string
  device: string
  model: string
  ready: boolean
}

/**
 * Transcription result
 */
export interface InferenceResult {
  text?: string
  confidence?: number
  latency_ms?: number
  error?: string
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
   * @param deviceId - Optional specific audio device ID
   */
  startRecording(deviceId?: string): Promise<void>

  /**
   * Stop audio recording and get transcription
   * @returns Transcription result text
   */
  stopRecording(): Promise<string>

  /**
   * Get list of available audio devices
   * @returns Array of audio devices
   */
  getAudioDevices(): Promise<AudioDevice[]>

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
   * @returns BackendInfo with runtime, device, model, and ready status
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
   * Get all vocabulary corrections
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
   *
   * Valid channels:
   * - 'audio-level' - Audio level (0-255)
   * - 'transcription-chunk' - Partial transcription text
   * - 'recording-state' - Recording status changes
   * - 'backend-status' - Backend status updates ('ready' | 'loading' | 'stopped')
   * - 'backend-progress' - Progress updates with percent and message
   *
   * @example
   * ```typescript
   * window.electronAPI.on('backend-progress', (event, data) => {
   *   console.log(`Progress: ${data.percent}% - ${data.message}`);
   * });
   * ```
   */
  on(
    channel: string,
    callback: (event: any, ...args: any[]) => void
  ): void

  /**
   * Remove an event listener
   * @param channel - Event channel name
   * @param callback - Previously registered callback function
   */
  off(
    channel: string,
    callback: (event: any, ...args: any[]) => void
  ): void
}

// Type definition for global window object
declare global {
  interface Window {
    electronAPI: ElectronAPI
  }
}

export {}
