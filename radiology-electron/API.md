# OMSAT-C Electron API Documentation

Complete reference for the Electron IPC API exposed via `window.electronAPI`.

## Overview

All Electron APIs are namespaced with the `omsat:` prefix for security and isolation. The API is type-safe when used with TypeScript.

## Table of Contents

- [Audio Recording](#audio-recording)
- [Backend Control](#backend-control)
- [Transcription](#transcription)
- [Vocabulary Management](#vocabulary-management)
- [Event Listeners](#event-listeners)
- [Error Handling](#error-handling)
- [Example Usage](#example-usage)

---

## Audio Recording

### `startRecording(): Promise<void>`

Starts audio recording with the microphone.

**Behavior:**
- Requests microphone access via system dialog
- Enables echo cancellation, noise suppression, and auto-gain control
- Applies a high-pass filter to remove rumble (cutoff is a user setting, 50-500 Hz, default 100 — issue #18)
- Decodes audio in overlapping 20-second windows every 18 seconds (`WindowScheduler`, `src/renderer/src/lib/windowScheduler.ts`), counted in samples, plus a display-only draft of the pending window about every 6 seconds

**Example:**
```typescript
await window.electronAPI.startRecording();
```

---

### `stopRecording(): Promise<{ success: boolean }>`

Acknowledges the stop request. Recording is chunked: audio is transcribed
during recording via `transcribeAudio`, and stopping intentionally keeps the
worker alive.

**Returns:**
- `Promise<{ success: boolean }>` - Acknowledgement that stop was processed

**Example:**
```typescript
await window.electronAPI.stopRecording();
```

---

## Backend Control

### `restartBackend(): Promise<IpcResult<{ success: boolean }>>`

Manually restarts the Python worker process.

**When to Use:**
- Worker crashes or becomes unresponsive
- After updating the MedASR model to trigger warmup recreation
- Manual recovery via UI Retry button

**Returns:**
- Resolves `{ success: boolean }` on acceptance, or an IpcFailure envelope (`{ error, code?, message? }`) — check with `isIpcFailure` before treating the restart as accepted (issue #18)
- If the old worker is stopped but a new one is not launched (worker integrity check failed, Python not found, worker script missing), it returns an IpcFailure envelope. A missing script is normally caught by the integrity check; the integrity and Python failures also send an error engine status naming the cause

**Behavior:**
1. Stops worker health check
2. Kills entire worker process tree (parent + JIT children)
3. Cleans up previous session PID file
4. Spawns new worker process
5. Restarts health check
6. Clears restart attempt counter

**Example:**
```typescript
try {
  const result = await window.electronAPI.restartBackend();
  if (result.success) {
    console.log('Backend restarted successfully');
    // Wait for backend to be ready
    await waitForBackendReady();
  }
} catch (error) {
  console.error('Failed to restart backend:', error);
}
```

---

### `getBackendInfo(): Promise<BackendInfo>`

Returns information about the backend runtime.

**Returns:**
```typescript
{
  runtime: string          // "Electron/Node"
  device: string           // "CPU (sherpa-onnx)" or "CPU (OpenVINO)"
  model: string            // "MedASR CTC INT8 (sherpa-onnx)" or "MedASR LASR-CTC FP32 (OpenVINO)"
  ready: boolean           // Is backend ready for transcription?
  status: string           // Cached status message ('ready' | 'loading' | 'stopped' | ...)
  message: string          // Cached human-readable status detail
  stages?: {
    vad: StageState
    abbreviations: StageState
    spelling: StageState
  }
}
```

`StageState` is `active`, `disabled`, `missing`, `failed`, or `unknown`. This is initialization evidence from the current worker. An absent `stages` field is unknown, including before a new or legacy worker reports capabilities. Transcription readiness is reported separately.

**Example:**
```typescript
const info = await window.electronAPI.getBackendInfo();
if (info.ready) {
  console.log('Ready for transcription:', info.model);
} else {
  console.log('Backend is not ready yet');
}
```

---

## Transcription

### `transcribeAudio(audioBuffer: Uint8Array, keepRange: KeepRange): Promise<InferenceResult>`

Transcribes audio data using the MedASR model.

**Parameters:**
- `audioBuffer` - WAV-formatted audio as `Uint8Array`
- `keepRange` (required) - `{ keepFromS: number, keepToS: number | null, prevTail?: { text: string, startS: number } }`: for an overlapping window, the span in seconds from the window start whose words this request owns (`keepToS: null` = to the end). The worker decodes the whole window and returns only the words that start inside the span; a spoken command or bracketed header is kept or dropped as one unit. `prevTail` is the previous window's `tail` (below) with `startS = tail.start_s - 18` (its start in this window's seconds); the worker drops this window's first word when it is the same word starting within 0.12 s, so a word both windows decoded at the seam is emitted once. When `prevTail` is an ordinary word (not a spoken period, question or exclamation mark, or line break), the window continues that sentence and its first word is not capitalised. There is one decode path (the overlapping window): a missing `keepRange` is rejected with `INVALID_AUDIO` by main, and a request that reaches the worker without one is rejected there as `INVALID_REQUEST_FORMAT`; nothing is decoded. Any other shape (unknown keys, non-finite numbers, `keepToS <= keepFromS`, a `prevTail.text` over 200 characters) is rejected with `INVALID_AUDIO`

**Returns:**
```typescript
{
  text?: string           // Transcribed text
  confidence?: number | null  // Confidence score (0.0 - 1.0; null when unavailable)
  latency_ms?: number     // Processing time in milliseconds
  error?: string          // Error message (if transcription failed)
  code?: string           // Structured error code (e.g. AUDIO_LOAD_FAILED, INFERENCE_FAILED)
  error_type?: string     // Structured error classification from the worker
  tail?: { text: string, start_s: number }  // Windowed requests (sherpa backend): the last kept word's normalized key and its start in this window's seconds; pass it as the next window's prevTail
}
```

**Behavior:**
1. Validates audio buffer (max 100MB, WAV `RIFF` magic bytes)
2. Streams the WAV bytes to the Python worker over stdin with a correlated
   request id (binary framing — the main process writes NO temp file;
   any `temp_audio` files are owned and swept by the worker)
3. Waits for the worker's transcription response; the per-request timeout
   scales with in-flight load (`TRANSCRIBE_TIMEOUT_MS × max(1, inFlight)`)
4. Returns the worker's structured result, or an error object with
   `error`/`code`/`error_type` fields on failure

**Example:**
```typescript
const wavBuffer = encodeAudioToWav(audioData); // Custom function

try {
  const result = await window.electronAPI.transcribeAudio(wavBuffer, { keepFromS: 0, keepToS: null });
  if (result.text) {
    console.log(`Transcribed: ${result.text}`);
    console.log(`Latency: ${result.latency_ms}ms`);
  } else if (result.error) {
    console.error(`Error: ${result.error}`);
  }
} catch (error) {
  console.error('Transcription error:', error);
}
```

---

## Vocabulary Management

### `addVocabularyTerm(spoken: string, correct: string): Promise<IpcResult<true>>`

Adds a custom vocabulary correction.

**Parameters:**
- `spoken` - The wrong term (as transcribed by the model)
- `correct` - The correct medical term

**Validation:**
- Both parameters must be strings
- Maximum 80 characters per term
- At most 128 corrections are stored (the same limit the worker applies, so every saved correction is applied). Replacing an existing term is always allowed; adding a new one past the limit returns an IpcFailure and leaves the saved file unchanged
- The correction is inserted exactly as typed (backslashes are not interpreted)
- Control characters removed (0x00-0x1F, 0x7F)

**Returns:**
- `true` on success, or an IpcFailure envelope — check with `isIpcFailure` before treating the save as applied (issue #18)

**Example:**
```typescript
const result = await window.electronAPI.addVocabularyTerm('cadiac', 'cardiac');
if (isIpcFailure(result)) {
  console.error(`Save failed: ${result.error}`);
}
```

---

### `deleteVocabularyTerm(spoken: string): Promise<IpcResult<boolean>>`

Deletes a vocabulary correction.

**Parameters:**
- `spoken` - The wrong term to remove

**Returns:**
- `true` when deleted, `false` when the term was not found, or an IpcFailure envelope — check with `isIpcFailure` first, then the boolean (issue #18)

**Example:**
```typescript
const result = await window.electronAPI.deleteVocabularyTerm('cadiac');
if (!isIpcFailure(result) && result === false) {
  console.log('Term not found');
}
```

---

### `getVocabularyTerms(): Promise<IpcResult<VocabularyData>>`

Returns all vocabulary corrections.

**Returns:**
- An IpcFailure envelope (`{ error, code?, message? }`) on handler failure, or
```typescript
{
  version?: string
  corrections?: Record<string, string>
  error?: string
}
```
(the success shape's own optional `error` field — check both before trusting `corrections`, issue #18)

**Example:**
```typescript
const vocab = await window.electronAPI.getVocabularyTerms();
if (isIpcFailure(vocab) || vocab.error) {
  console.error(`Load failed: ${isIpcFailure(vocab) ? vocab.error : vocab.error}`);
} else {
  console.log('Vocabulary entries:', Object.keys(vocab.corrections || {}));
}
```

---

## Event Listeners

### `on(channel: string, callback: (event, ...args) => void): () => void`

Registers an event listener and returns an unsubscribe function.

**Valid Channels** (the only channels the main process emits; audio levels
are computed renderer-side from WebAudio — there is no `audio-level` event):

| Channel | Description | Data |
|---------|-------------|------|
| `backend-status` | Backend status updates | `{ status, message, error?, detail? }` |
| `backend-progress` | Progress updates | `{ percent, message }` |

**Example:**
```typescript
// Progress monitoring
const unsubscribeProgress = window.electronAPI.on('backend-progress', (event, data) => {
  console.log(`Progress: ${data.percent}% - ${data.message}`);
  updateProgressBar(data.percent);
});

// Backend status
const unsubscribe = window.electronAPI.on('backend-status', (event, status) => {
  setBackendStatus(status);
});

// Stop listening: call the function `on` returned
unsubscribe();
unsubscribeProgress();
```

**Removing a listener:** the returned unsubscribe function is the only way to
stop listening; there is no `off()` method. A callback passed through
`contextBridge` reaches the preload script (which runs in Electron's isolated
world) as a fresh proxy on every call,
so a later `removeListener(channel, callback)` could never match the one
that was registered. The unsubscribe closure holds the exact wrapper that was
registered. In React, return it from the effect:

```typescript
useEffect(() => {
  const unsubscribe = window.electronAPI.on('backend-status', handleStatus);
  return unsubscribe;
}, []);
```

---

## Error Handling

All API methods return Promises that can reject. Always use `try/catch` to handle errors.

**Error surfaces** (how error codes actually reach the renderer):

| Surface | Codes | Notes |
|---------|-------|-------|
| `transcribeAudio` result fields | `AUDIO_LOAD_FAILED`, `INFERENCE_FAILED`, `REQUEST_TOO_LARGE`, … | Worker failures arrive as RESOLVED result objects with `error`/`code`/`error_type` fields — check `result.error`, not a rejected promise. `REQUEST_TOO_LARGE` (issue #15) is emitted when a stdin envelope line exceeds 1 MiB |
| Any invoke method's result | `INTERNAL_ERROR` | The error boundary catches unhandled handler exceptions and the invoke RESOLVES with `{ error: "Internal error in <name>", code: "INTERNAL_ERROR", message }` — it does not reject |
| `backend-status` events | `PYTHON_NOT_FOUND`, startup errors | Worker startup failures arrive as event payloads (`{ status, message, error, detail? }`), not invoke results |

**Example:**
```typescript
const wavBuffer = encodeAudioToWav(audioData); // Custom function
const result = await window.electronAPI.transcribeAudio(wavBuffer, { keepFromS: 0, keepToS: null });
if (result.code === 'INTERNAL_ERROR') {
  // Unhandled main-process exception: the invoke RESOLVED with the
  // error-boundary envelope rather than rejecting.
  alert('Unexpected error: ' + result.message);
} else if (result.error) {
  // Worker failures resolve here with structured fields
  console.error('Transcription failed:', result.error, result.code, result.error_type);
}
```

---

## Example Usage

Complete example of setting up audio recording and transcription:

```typescript
import { useState, useEffect } from 'react';

export function RecordingComponent() {
  const [isRecording, setIsRecording] = useState(false);
  const [transcription, setTranscription] = useState('');
  const [backendReady, setBackendReady] = useState(false);
  const [progress, setProgress] = useState(0);

  // Initialize backend
  useEffect(() => {
    async function init() {
      await window.electronAPI.getBackendInfo();
      window.electronAPI.on('backend-status', (event, status) => {
        setBackendReady(status.ready);
      });
    }
    init();
  }, []);

  // Handle progress updates
  useEffect(() => {
    window.electronAPI.on('backend-progress', (event, data) => {
      setProgress(data.percent);
    });
  }, []);

  const startRecording = async () => {
    try {
      await window.electronAPI.startRecording();
      setIsRecording(true);
    } catch (error) {
      console.error('Failed to start recording:', error);
    }
  };

  const stopRecording = async () => {
    try {
      // Stopping keeps the worker alive; transcription arrives per-chunk
      // through `transcribeAudio` while recording.
      await window.electronAPI.stopRecording();
      setIsRecording(false);
    } catch (error) {
      console.error('Failed to stop recording:', error);
    }
  };

  const restartBackend = async () => {
    try {
      await window.electronAPI.restartBackend();
    } catch (error) {
      console.error('Failed to restart backend:', error);
    }
  };

  return (
    <div>
      <div>
        <span>Backend Ready: {backendReady ? 'Yes' : 'No'}</span>
        <span>Progress: {progress}%</span>
      </div>

      <button
        onClick={isRecording ? stopRecording : startRecording}
        disabled={!backendReady}
      >
        {isRecording ? 'Stop' : 'Record'}
      </button>

      <div>{transcription}</div>

      {backendReady && (
        <button onClick={restartBackend}>Retry</button>
      )}
    </div>
  );
}
```

---

For more information, see [README.md](./README.md).

## Window close coordination

The main process requests confirmation using `onWindowCloseRequested(handler)`. The callback receives a numeric request identifier and its returned function unsubscribes. Call `completeWindowClose(id, discard)` after the user decides and any confirmed recording teardown completes. A stale request, an invalid decision or an unauthorized frame is rejected.
