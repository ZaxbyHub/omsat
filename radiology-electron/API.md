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

### `startRecording(deviceId?: string): Promise<void>`

Starts audio recording with the microphone.

**Parameters:**
- `deviceId` (optional) - Specific audio device ID

**Behavior:**
- Requests microphone access via system dialog
- Enables echo cancellation, noise suppression, and auto-gain control
- Applies high-pass filter (100Hz cutoff) to remove rumble
- Captures audio in fixed 8‑second (8000 ms) chunks as defined by `CHUNK_DURATION_MS` for consistent processing latency

**Example:**
```typescript
await window.electronAPI.startRecording();
```

---

### `stopRecording(): Promise<string>`

Stops recording and returns the transcription.

**Returns:**
- `Promise<string>` - Transcribed text from the audio chunk

**Behavior:**
- Flushes any pending audio buffer
- Transcribes the audio using the Whisper model
- Applies post-processing (stitching, vocabulary corrections)

**Example:**
```typescript
const transcription = await window.electronAPI.stopRecording();
console.log('Transcription:', transcription);
```

---

### `getAudioDevices(): Promise<AudioDevice[]>`

Returns a list of available audio input devices.

**Returns:**
- `Promise<AudioDevice[]>` - Array of audio devices with `deviceId`, `label`, and `kind`

**Example:**
```typescript
const devices = await window.electronAPI.getAudioDevices();
devices.forEach(device => {
  console.log(`${device.label}: ${device.deviceId}`);
});
```

---

## Backend Control

### `restartBackend(): Promise<{ success: boolean }>`

Manually restarts the Python worker process.

**When to Use:**
- Worker crashes or becomes unresponsive
- After updating the Whisper model to trigger warmup recreation
- Manual recovery via UI Retry button

**Returns:**
- `Promise<{ success: boolean }>` - Resolves when restart is initiated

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
  device: string           // "CPU/OpenVINO"
  model: string            // "OMSAT-C Medical Whisper"
  ready: boolean           // Is backend ready for transcription?
}
```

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

### `getBackendStatus(): Promise<BackendStatus>`

Returns the current backend status.

**Returns:**
```typescript
{
  status: 'ready' | 'loading' | 'stopped'
  ready: boolean
  running: boolean
}
```

**Example:**
```typescript
const status = await window.electronAPI.getBackendStatus();
switch (status.status) {
  case 'ready':
    console.log('Backend is ready');
    break;
  case 'loading':
    console.log('Backend is loading models...');
    break;
  case 'stopped':
    console.log('Backend is stopped');
    break;
}
```

---

## Transcription

### `transcribeAudio(audioBuffer: Uint8Array): Promise<InferenceResult>`

Transcribes audio data using the Whisper model.

**Parameters:**
- `audioBuffer` - WAV-formatted audio as `Uint8Array`

**Returns:**
```typescript
{
  text?: string           // Transcribed text
  confidence?: number     // Confidence score (0.0 - 1.0)
  latency_ms?: number     // Processing time in milliseconds
  error?: string          // Error message (if transcription failed)
}
```

**Behavior:**
1. Validates audio buffer (max 100MB, WAV format)
2. Saves buffer to temp file
3. Sends request to Python worker
4. Waits for transcription response (10s timeout)
5. Cleans up temp file

**Example:**
```typescript
const wavBuffer = encodeAudioToWav(audioData); // Custom function

try {
  const result = await window.electronAPI.transcribeAudio(wavBuffer);
  if (result.text) {
    console.log(`Transcribed: ${result.text}`);
    console.log(`Confidence: ${result.confidence?.toFixed(2)}`);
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

### `addVocabularyTerm(spoken: string, correct: string): Promise<void>`

Adds a custom vocabulary correction.

**Parameters:**
- `spoken` - The wrong term (as transcribed by the model)
- `correct` - The correct medical term

**Validation:**
- Both parameters must be strings
- Maximum 100 characters per term
- Control characters removed (0x00-0x1F, 0x7F)

**Example:**
```typescript
await window.electronAPI.addVocabularyTerm('cadiac', 'cardiac');
```

---

### `deleteVocabularyTerm(spoken: string): Promise<void>`

Deletes a vocabulary correction.

**Parameters:**
- `spoken` - The wrong term to remove

**Example:**
```typescript
await window.electronAPI.deleteVocabularyTerm('cadiac');
```

---

### `getVocabularyTerms(): Promise<VocabularyData>`

Returns all vocabulary corrections.

**Returns:**
```typescript
{
  version?: string
  corrections?: Record<string, string>
  error?: string
}
```

**Example:**
```typescript
const vocab = await window.electronAPI.getVocabularyTerms();
console.log('Vocabulary entries:', Object.keys(vocab.corrections || {}));
```

---

### `clearTranscript(): Promise<void>`

Clears the current transcription session.

**Behavior:**
- Does not affect vocabulary
- Clears in-memory transcription buffer

**Example:**
```typescript
await window.electronAPI.clearTranscript();
```

---

## Event Listeners

### `on(channel: string, callback: (event, ...args) => void): void`

Registers an event listener.

**Valid Channels:**

| Channel | Description | Data |
|---------|-------------|------|
| `audio-level` | Audio level updates | `number` (0-255) |
| `transcription-chunk` | Partial transcription | `string` |
| `recording-state` | Recording status changes | `{ isRecording: boolean }` |
| `backend-status` | Backend status updates | `{ status, ready, running }` |
| `backend-progress` | Progress updates | `{ percent, message }` |

**Example:**
```typescript
// Progress monitoring
window.electronAPI.on('backend-progress', (event, data) => {
  console.log(`Progress: ${data.percent}% - ${data.message}`);
  updateProgressBar(data.percent);
});

// Audio level
window.electronAPI.on('audio-level', (event, level) => {
  setAudioLevel(level);
});

// Recording state
window.electronAPI.on('recording-state', (event, state) => {
  setIsRecording(state.isRecording);
});

// Backend status
window.electronAPI.on('backend-status', (event, status) => {
  setBackendStatus(status);
});
```

---

### `off(channel: string, callback: (event, ...args) => void): void`

Removes an event listener.

**Example:**
```typescript
const callback = (event, data) => {
  console.log(data);
};

window.electronAPI.on('audio-level', callback);

// Later, remove the listener
window.electronAPI.off('audio-level', callback);
```

---

## Error Handling

All API methods return Promises that can reject. Always use `try/catch` to handle errors.

**Common Error Codes:**

| Code | Description |
|------|-------------|
| `PYTHON_NOT_FOUND` | Python interpreter not found |
| `PYTHON_INVALID` | Python executable is invalid |
| `PYTHON_EXEC_FAILED` | Failed to execute Python script |
| `PYTHON_TIMEOUT` | Worker startup exceeded timeout |
| `AUDIO_LOAD_FAILED` | Audio file cannot be loaded |
| `INFERENCE_FAILED` | Model inference failed |

**Example:**
```typescript
try {
  const transcription = await window.electronAPI.stopRecording();
  console.log('Transcription:', transcription);
} catch (error) {
  console.error('Recording error:', error);

  // Handle specific error types
  if (error.code === 'PYTHON_NOT_FOUND') {
    alert('Python is not installed or not in PATH');
  } else if (error.code === 'AUDIO_LOAD_FAILED') {
    alert('Failed to load audio file');
  } else {
    alert('An error occurred: ' + error.message);
  }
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
  const [audioLevel, setAudioLevel] = useState(0);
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

  // Handle audio level
  useEffect(() => {
    window.electronAPI.on('audio-level', (event, level) => {
      setAudioLevel(level);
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
      const text = await window.electronAPI.stopRecording();
      setTranscription(text);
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
