# Medical Voice Transcription Application - Phase 3 Implementation Guide

**Project:** Radiology Transcriber  
**Phase:** 3 (UI/UX Completion & Robustness)  
**Prerequisite:** Phase 2 complete (see `PHASE2_COMPLETION_REPORT.md`)  
**Date:** January 31, 2026  
**Target:** Smaller LLM implementation

---

## Executive Summary

Phase 1 built the Tauri 2.x + React + Rust scaffolding. Phase 2 connected the MedASR inference pipeline end-to-end. Phase 3 transforms this from a functional prototype into a tool a radiologist can actually sit down and use in a clinical environment.

The work falls into **eight sequential tasks** across three categories:

1. **Fix existing bugs** (Tasks 1-2) - The frontend has broken imports and the ControlBar doesn't actually call Tauri commands.
2. **Complete the UI** (Tasks 3-6) - Settings panel, training mode, keyboard shortcuts, status bar.
3. **Improve audio intelligence** (Tasks 7-8) - VAD-driven chunking and overlap stitching.

**Critical Constraints (unchanged from Phase 2):**
- All inference runs locally via OpenVINO on Intel hardware
- No network dependencies at runtime
- Plain text output only (PACS compatibility)
- Target latency: less than 2.5 seconds end-to-end
- Maintain dark clinical UI theme

---

## Current State Assessment

### What Works
| Component | Status | File |
|-----------|--------|------|
| Tauri 2.x framework | Working | `src-tauri/tauri.conf.json` |
| Audio capture (cpal) | Working | `src-tauri/src/audio/capture.rs` |
| Audio buffer (20s chunks) | Working | `src-tauri/src/audio/buffer.rs` |
| Python inference worker | Working | `python/inference_worker.py` |
| Rust subprocess management | Working | `src-tauri/src/inference/worker.rs` |
| Abbreviation expansion | Working | `data/vocabulary/abbreviations.json` |
| Clipboard (Windows) | Working | `src-tauri/src/clipboard_helper.rs` |
| Dark clinical CSS theme | Working | `src/styles/globals.css` |
| Zustand state store | Working | `src/stores/appStore.ts` |
| 8 Tauri IPC commands | Working | `src-tauri/src/commands.rs` |

### What Is Broken or Incomplete
| Issue | Severity | Details |
|-------|----------|---------|
| `ControlBar.tsx` imports from wrong API | **CRITICAL** | Line 6: `import { copyToClipboard } from '@tauri-apps/api/clipboard'` - This module does not exist in Tauri 2.x. Should use `invoke('copy_to_clipboard', ...)` |
| `ControlBar.tsx` doesn't call Tauri commands | **CRITICAL** | `handleRecordToggle` only sets local state (`setRecording`), never calls `invoke('start_recording')` or `invoke('stop_recording')`. Recording button is cosmetic only. |
| `useAudio.ts` imports from wrong API | **CRITICAL** | Line 2: `import { getAudioDevices } from '@tauri-apps/api/tauri'` - This module does not exist in Tauri 2.x. Should use `invoke('get_audio_devices')` from `@tauri-apps/api/core` |
| `TranscriptionPanel.tsx` clear is broken | **HIGH** | `handleClear` calls `appendTranscript('')` which appends empty string instead of clearing. Should call `setTranscript('')` |
| `AudioLevelMeter` is never fed real data | **MEDIUM** | `useTranscription` listens for `audio-level` events but the Rust backend never emits them |
| VAD is placeholder only | **MEDIUM** | `vad.rs` is a simple energy threshold, not integrated into the audio pipeline |
| No Settings Panel | **MEDIUM** | Architecture spec requires `SettingsPanel.tsx` - does not exist |
| No Training Mode | **MEDIUM** | Architecture spec requires `TrainingMode.tsx` - does not exist |
| No keyboard shortcuts | **LOW** | Architecture spec requires Space, Ctrl+C, Escape, F2 shortcuts |
| No StatusBar component | **LOW** | Architecture spec requires backend/model/performance indicators |
| `InferenceBackend` enum exists but is unused | **LOW** | `inference/mod.rs` exports it but nothing references it |

### Registered Tauri IPC Commands (8 total)
```
get_audio_devices       -> Vec<AudioDeviceInfo>
start_recording         -> ()           (takes optional device_id, starts worker + capture)
stop_recording          -> String       (stops capture, flushes buffer, returns transcript)
get_backend_info        -> BackendInfo  (runtime, device, model, ready)
copy_to_clipboard       -> ()           (takes text string)
transcribe_audio        -> JSON         (takes audio_path, returns text/confidence/latency)
start_inference_worker  -> ()
stop_inference_worker   -> ()
```

### Current Zustand Store Interface
```typescript
interface AppState {
  isRecording: boolean;
  audioLevel: number;
  transcript: string;
  backend: 'cpu' | 'openvino';
  selectedDevice: string | null;
  isTranscribing: boolean;
  setRecording: (recording: boolean) => void;
  setAudioLevel: (level: number) => void;
  setTranscript: (text: string) => void;
  appendTranscript: (text: string) => void;
  setBackend: (backend: 'cpu' | 'openvino') => void;
  setSelectedDevice: (deviceId: string | null) => void;
  setIsTranscribing: (isTranscribing: boolean) => void;
}
```

### Project File Inventory
```
radiology-transcriber/
├── src-tauri/
│   ├── src/
│   │   ├── main.rs                 # Entry point, registers 8 commands
│   │   ├── lib.rs                  # Module exports
│   │   ├── state.rs                # AppState (audio_capture, inference_manager, transcript)
│   │   ├── commands.rs             # 8 Tauri IPC command handlers
│   │   ├── clipboard_helper.rs     # Cross-platform clipboard (Windows/Mac/Linux)
│   │   ├── audio/
│   │   │   ├── mod.rs              # AudioDeviceInfo, AudioLevel types
│   │   │   ├── capture.rs          # cpal audio capture with WAV channel
│   │   │   ├── buffer.rs           # 20s chunk buffer with 2s overlap + unit tests
│   │   │   └── vad.rs              # PLACEHOLDER: simple energy-based VAD
│   │   └── inference/
│   │       ├── mod.rs              # Exports BackendInfo, InferenceBackend, InferenceManager
│   │       ├── manager.rs          # InferenceManager wrapping InferenceWorker in Mutex
│   │       └── worker.rs           # Python subprocess spawn/stop/transcribe + model check
│   ├── Cargo.toml                  # Dependencies: tauri 2, cpal, hound, tempfile, arboard
│   ├── build.rs                    # Tauri build script
│   └── tauri.conf.json             # App config (900x700, dark theme)
├── src/
│   ├── main.tsx                    # React entry point
│   ├── App.tsx                     # Layout: title bar + ControlBar + TranscriptionPanel
│   ├── components/
│   │   ├── TranscriptionPanel.tsx  # Transcript textarea with word/char count
│   │   ├── ControlBar.tsx          # Record/Copy/Clear buttons + device selector (BROKEN)
│   │   ├── AudioLevelMeter.tsx     # 10-bar visual level indicator
│   │   └── common/
│   │       └── Button.tsx          # Reusable button with variants
│   ├── hooks/
│   │   ├── useTranscription.ts     # Listens for transcription-chunk + audio-level events
│   │   └── useAudio.ts             # Device enumeration (BROKEN IMPORT)
│   ├── stores/
│   │   └── appStore.ts             # Zustand store with persistence
│   └── styles/
│       └── globals.css             # Dark clinical theme CSS variables
├── python/
│   ├── inference_worker.py         # Full MedASR + OpenVINO inference worker
│   └── requirements.txt            # Python dependencies
├── scripts/
│   ├── export_model.py             # MedASR -> OpenVINO IR export
│   ├── prepare_lm_data.py          # Synthetic radiology corpus generator
│   └── requirements-export.txt     # Export script dependencies
├── data/
│   ├── models/                     # Empty (model must be exported first)
│   └── vocabulary/
│       ├── abbreviations.json      # 35 radiology abbreviations
│       └── radlex-core.json        # RadLex anatomy/pathology/descriptors/contrast
├── index.html                      # HTML entry point
├── package.json                    # React 18, Zustand 4, Tauri API 2, Vite 5
├── vite.config.ts                  # Vite config with @ alias
├── tsconfig.json                   # TypeScript config
└── tsconfig.node.json              # Node TypeScript config
```

---

## Task Dependency Graph

```
TASK 1 (Fix Frontend Imports) ──┐
                                ├──► TASK 3 (Settings Panel) ──┐
TASK 2 (Fix ControlBar Logic) ──┘                              │
                                                               ├──► TASK 7 (VAD Integration)
TASK 4 (Training Mode) ────────────────────────────────────────┤
                                                               │
TASK 5 (Keyboard Shortcuts) ───────────────────────────────────┤
                                                               │
TASK 6 (StatusBar + Audio Level) ──────────────────────────────┘
                                                               │
TASK 8 (Overlap Stitching) ────────────────────────────────────┘
```

**Tasks 1-2 MUST be completed first.** They fix critical bugs that prevent the app from functioning. Tasks 3-6 can be done in any order. Tasks 7-8 depend on the UI being complete.

---

## TASK 1: Fix Broken Frontend Imports

**Goal:** Fix all Tauri API import errors so the frontend compiles and communicates with the backend.

**Priority:** CRITICAL - App cannot function without this.

### Step 1.1: Fix `useAudio.ts`

**File:** `src/hooks/useAudio.ts`

The current code imports from a non-existent Tauri 2.x module:
```typescript
// BROKEN - this module does not exist in Tauri 2.x
import { getAudioDevices } from '@tauri-apps/api/tauri';
```

**Replace the entire file with:**

```typescript
import { useState, useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '../stores/appStore';

interface AudioDevice {
  id: string;
  name: string;
  is_default: boolean;
}

export function useAudioDevices() {
  const [devices, setDevices] = useState<AudioDevice[]>([]);
  const selectedDevice = useAppStore((state) => state.selectedDevice);
  const setSelectedDevice = useAppStore((state) => state.setSelectedDevice);

  useEffect(() => {
    async function loadDevices() {
      try {
        const deviceList = await invoke<AudioDevice[]>('get_audio_devices');
        setDevices(deviceList);

        if (!selectedDevice && deviceList.length > 0) {
          const defaultDevice = deviceList.find((d) => d.is_default);
          if (defaultDevice) {
            setSelectedDevice(defaultDevice.id);
          }
        }
      } catch (error) {
        console.error('Failed to load audio devices:', error);
      }
    }

    loadDevices();
  }, []);

  const handleDeviceChange = (deviceId: string | null) => {
    setSelectedDevice(deviceId);
  };

  return { devices, selectedDevice, handleDeviceChange };
}
```

### Step 1.2: Fix `ControlBar.tsx` Import

**File:** `src/components/ControlBar.tsx`

Remove the broken import on line 6:
```typescript
// REMOVE THIS LINE:
import { copyToClipboard } from '@tauri-apps/api/clipboard';
```

Add the correct import:
```typescript
import { invoke } from '@tauri-apps/api/core';
```

### Validation Criteria
- [ ] `npm run build` succeeds without import errors
- [ ] No references to `@tauri-apps/api/tauri` or `@tauri-apps/api/clipboard`
- [ ] All Tauri API calls use `invoke()` from `@tauri-apps/api/core`

---

## TASK 2: Fix ControlBar Recording Logic

**Goal:** Make the Record/Copy/Clear buttons actually call Tauri backend commands.

**Priority:** CRITICAL - Recording button is currently cosmetic only.

### Step 2.1: Rewrite ControlBar.tsx

**File:** `src/components/ControlBar.tsx`

The current `handleRecordToggle` only sets local state. It never calls `invoke('start_recording')` or `invoke('stop_recording')`.

**Replace the entire file with:**

```typescript
import React from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '../stores/appStore';
import { useAudioDevices } from '../hooks/useAudio';
import { AudioLevelMeter } from './AudioLevelMeter';
import { Button } from './common/Button';

export function ControlBar() {
  const { isRecording, setRecording, transcript, setTranscript, audioLevel, selectedDevice } = useAppStore();
  const { devices, handleDeviceChange } = useAudioDevices();

  const handleRecordToggle = async () => {
    try {
      if (isRecording) {
        const finalText = await invoke<string>('stop_recording');
        setRecording(false);
        if (finalText) {
          setTranscript(transcript + (transcript ? ' ' : '') + finalText);
        }
      } else {
        setTranscript('');
        await invoke('start_recording', { deviceId: selectedDevice });
        setRecording(true);
      }
    } catch (error) {
      console.error('Recording error:', error);
      setRecording(false);
    }
  };

  const handleCopy = async () => {
    try {
      await invoke('copy_to_clipboard', { text: transcript });
    } catch (error) {
      console.error('Failed to copy:', error);
    }
  };

  const handleClear = () => {
    setTranscript('');
  };

  const handleDeviceSelect = (e: React.ChangeEvent<HTMLSelectElement>) => {
    handleDeviceChange(e.target.value || null);
  };

  return (
    <div className="flex items-center justify-between gap-4 p-4 bg-bg-secondary border-b border-border-color">
      {/* Left side - Device selector */}
      <div className="flex items-center gap-2 flex-1">
        <span className="text-sm text-text-secondary">Device:</span>
        <select
          value={selectedDevice || ''}
          onChange={handleDeviceSelect}
          disabled={isRecording}
          className="bg-bg-tertiary text-text-primary rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-accent-info disabled:opacity-50"
        >
          <option value="">Default Device</option>
          {devices.map((device) => (
            <option key={device.id} value={device.id}>
              {device.name}
            </option>
          ))}
        </select>
      </div>

      {/* Center - Record button */}
      <div className="flex items-center gap-4">
        <AudioLevelMeter level={audioLevel} />
        <Button
          variant={isRecording ? 'danger' : 'primary'}
          size="large"
          onClick={handleRecordToggle}
        >
          {isRecording ? 'Stop Recording' : 'Start Recording'}
        </Button>
      </div>

      {/* Right side - Actions */}
      <div className="flex items-center gap-2">
        <Button variant="ghost" size="small" onClick={handleCopy} disabled={!transcript}>
          Copy
        </Button>
        <Button variant="ghost" size="small" onClick={handleClear}>
          Clear
        </Button>
      </div>
    </div>
  );
}
```

### Step 2.2: Fix TranscriptionPanel Clear

**File:** `src/components/TranscriptionPanel.tsx`

Change the `handleClear` function:
```typescript
// BEFORE (broken - appends empty string):
const handleClear = () => {
  appendTranscript('');
};

// AFTER (correct - resets transcript):
const handleClear = () => {
  setTranscript('');
};
```

Also update the destructured imports at the top:
```typescript
// BEFORE:
const { transcript, appendTranscript } = useAppStore();

// AFTER:
const { transcript, setTranscript, appendTranscript } = useAppStore();
```

### Validation Criteria
- [ ] Clicking "Start Recording" calls `invoke('start_recording')` and starts audio capture
- [ ] Clicking "Stop Recording" calls `invoke('stop_recording')` and displays transcript
- [ ] Clicking "Copy" calls `invoke('copy_to_clipboard')` with the transcript text
- [ ] Clicking "Clear" resets the transcript to empty string
- [ ] Device selector is disabled while recording

---

## TASK 3: Settings Panel

**Goal:** Create a slide-out settings panel for audio device, backend, and vocabulary configuration.

**Priority:** MEDIUM

### Step 3.1: Add Settings State to Store

**File:** `src/stores/appStore.ts`

Add to the interface:
```typescript
interface AppState {
  // ... existing fields ...
  settingsOpen: boolean;
  decodingMode: 'greedy' | 'beam_search';
  setSettingsOpen: (open: boolean) => void;
  setDecodingMode: (mode: 'greedy' | 'beam_search') => void;
}
```

Add to the store:
```typescript
settingsOpen: false,
decodingMode: 'greedy',
setSettingsOpen: (open) => set({ settingsOpen: open }),
setDecodingMode: (mode) => set({ decodingMode: mode }),
```

### Step 3.2: Create SettingsPanel Component

**File:** `src/components/SettingsPanel.tsx` (NEW)

```typescript
import React, { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '../stores/appStore';
import { useAudioDevices } from '../hooks/useAudio';
import { Button } from './common/Button';

interface BackendInfo {
  runtime: string;
  device: string;
  model: string;
  ready: boolean;
}

export function SettingsPanel() {
  const { settingsOpen, setSettingsOpen, decodingMode, setDecodingMode } = useAppStore();
  const { devices, selectedDevice, handleDeviceChange } = useAudioDevices();
  const [backendInfo, setBackendInfo] = useState<BackendInfo | null>(null);

  useEffect(() => {
    if (settingsOpen) {
      invoke<BackendInfo>('get_backend_info')
        .then(setBackendInfo)
        .catch(console.error);
    }
  }, [settingsOpen]);

  if (!settingsOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex">
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-black bg-opacity-50"
        onClick={() => setSettingsOpen(false)}
      />

      {/* Panel */}
      <div className="relative ml-auto w-96 h-full bg-bg-secondary border-l border-border-color overflow-y-auto">
        <div className="p-6">
          <div className="flex items-center justify-between mb-6">
            <h2 className="text-xl font-semibold text-text-primary">Settings</h2>
            <Button variant="ghost" size="small" onClick={() => setSettingsOpen(false)}>
              Close
            </Button>
          </div>

          {/* Audio Device */}
          <section className="mb-6">
            <h3 className="text-sm font-medium text-text-secondary mb-2">Audio Input Device</h3>
            <select
              value={selectedDevice || ''}
              onChange={(e) => handleDeviceChange(e.target.value || null)}
              className="w-full bg-bg-tertiary text-text-primary rounded-lg px-3 py-2 text-sm"
            >
              <option value="">Default Device</option>
              {devices.map((device) => (
                <option key={device.id} value={device.id}>{device.name}</option>
              ))}
            </select>
          </section>

          {/* Decoding Mode */}
          <section className="mb-6">
            <h3 className="text-sm font-medium text-text-secondary mb-2">Decoding Mode</h3>
            <div className="flex flex-col gap-2">
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="radio"
                  name="decoding"
                  value="greedy"
                  checked={decodingMode === 'greedy'}
                  onChange={() => setDecodingMode('greedy')}
                  className="accent-accent-info"
                />
                <div>
                  <span className="text-sm text-text-primary">Low Latency (Greedy)</span>
                  <p className="text-xs text-text-tertiary">Faster, slightly less accurate</p>
                </div>
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="radio"
                  name="decoding"
                  value="beam_search"
                  checked={decodingMode === 'beam_search'}
                  onChange={() => setDecodingMode('beam_search')}
                  className="accent-accent-info"
                />
                <div>
                  <span className="text-sm text-text-primary">High Accuracy (Beam Search)</span>
                  <p className="text-xs text-text-tertiary">Requires KenLM language model</p>
                </div>
              </label>
            </div>
          </section>

          {/* Backend Info */}
          <section className="mb-6">
            <h3 className="text-sm font-medium text-text-secondary mb-2">Inference Backend</h3>
            {backendInfo ? (
              <div className="bg-bg-primary rounded-lg p-4 space-y-2">
                <div className="flex justify-between">
                  <span className="text-sm text-text-secondary">Runtime</span>
                  <span className="text-sm text-text-primary">{backendInfo.runtime}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-sm text-text-secondary">Device</span>
                  <span className="text-sm text-text-primary">{backendInfo.device}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-sm text-text-secondary">Model</span>
                  <span className="text-sm text-text-primary">{backendInfo.model}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-sm text-text-secondary">Status</span>
                  <span className={`text-sm ${backendInfo.ready ? 'text-accent-success' : 'text-accent-warning'}`}>
                    {backendInfo.ready ? 'Ready' : 'Not Loaded'}
                  </span>
                </div>
              </div>
            ) : (
              <p className="text-sm text-text-tertiary">Loading...</p>
            )}
          </section>

          {/* Keyboard Shortcuts Reference */}
          <section>
            <h3 className="text-sm font-medium text-text-secondary mb-2">Keyboard Shortcuts</h3>
            <div className="bg-bg-primary rounded-lg p-4 space-y-2 text-sm">
              <div className="flex justify-between">
                <span className="text-text-secondary">Toggle Recording</span>
                <kbd className="px-2 py-0.5 bg-bg-tertiary rounded text-text-primary">Space</kbd>
              </div>
              <div className="flex justify-between">
                <span className="text-text-secondary">Copy Transcript</span>
                <kbd className="px-2 py-0.5 bg-bg-tertiary rounded text-text-primary">Ctrl+C</kbd>
              </div>
              <div className="flex justify-between">
                <span className="text-text-secondary">Clear Transcript</span>
                <kbd className="px-2 py-0.5 bg-bg-tertiary rounded text-text-primary">Escape</kbd>
              </div>
              <div className="flex justify-between">
                <span className="text-text-secondary">Training Mode</span>
                <kbd className="px-2 py-0.5 bg-bg-tertiary rounded text-text-primary">F2</kbd>
              </div>
              <div className="flex justify-between">
                <span className="text-text-secondary">Settings</span>
                <kbd className="px-2 py-0.5 bg-bg-tertiary rounded text-text-primary">Ctrl+,</kbd>
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
```

### Step 3.3: Add Settings Button to App.tsx

**File:** `src/App.tsx`

Add a settings gear icon button in the title bar (right side), and render `<SettingsPanel />`:

```typescript
import { SettingsPanel } from './components/SettingsPanel';

// Inside the title bar div, add a settings button:
<button
  onClick={() => useAppStore.getState().setSettingsOpen(true)}
  className="p-2 rounded-lg hover:bg-bg-tertiary text-text-secondary hover:text-text-primary"
  title="Settings (Ctrl+,)"
>
  {/* Gear icon SVG */}
</button>

// Before closing </div> of the root element:
<SettingsPanel />
```

### Validation Criteria
- [ ] Settings panel opens/closes
- [ ] Audio device list populates from backend
- [ ] Backend info displays correctly
- [ ] Decoding mode selection persists via Zustand

---

## TASK 4: Training Mode (User Vocabulary)

**Goal:** Allow users to click words in the transcript to correct them, building a personal vocabulary.

**Priority:** MEDIUM

### Step 4.1: Create User Vocabulary File

**File:** `data/vocabulary/user_vocab.json` (NEW - created at runtime)

```json
{
  "version": "1.0",
  "corrections": {}
}
```

### Step 4.2: Add Vocabulary IPC Commands

**File:** `src-tauri/src/commands.rs`

Add two new commands:

```rust
#[tauri::command]
pub fn add_vocabulary_term(
    spoken: String,
    correct: String,
) -> Result<(), String> {
    let vocab_path = std::env::current_exe()
        .map_err(|e| e.to_string())?
        .parent().ok_or("No parent")?
        .join("data/vocabulary/user_vocab.json");

    let mut vocab: serde_json::Value = if vocab_path.exists() {
        let content = std::fs::read_to_string(&vocab_path).map_err(|e| e.to_string())?;
        serde_json::from_str(&content).unwrap_or(serde_json::json!({"version": "1.0", "corrections": {}}))
    } else {
        serde_json::json!({"version": "1.0", "corrections": {}})
    };

    vocab["corrections"][&spoken] = serde_json::Value::String(correct);

    std::fs::write(&vocab_path, serde_json::to_string_pretty(&vocab).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;

    Ok(())
}

#[tauri::command]
pub fn get_vocabulary_terms() -> Result<serde_json::Value, String> {
    let vocab_path = std::env::current_exe()
        .map_err(|e| e.to_string())?
        .parent().ok_or("No parent")?
        .join("data/vocabulary/user_vocab.json");

    if vocab_path.exists() {
        let content = std::fs::read_to_string(&vocab_path).map_err(|e| e.to_string())?;
        serde_json::from_str(&content).map_err(|e| e.to_string())
    } else {
        Ok(serde_json::json!({"version": "1.0", "corrections": {}}))
    }
}
```

Register in `main.rs`:
```rust
commands::add_vocabulary_term,
commands::get_vocabulary_terms,
```

### Step 4.3: Update Python Worker to Load User Vocabulary

**File:** `python/inference_worker.py`

Add after `load_abbreviations()`:

```python
USER_VOCAB_PATH = VOCAB_DIR / "user_vocab.json"

def load_user_vocab():
    if not USER_VOCAB_PATH.exists():
        return {}
    try:
        with open(USER_VOCAB_PATH) as f:
            return json.load(f).get("corrections", {})
    except:
        return {}

def apply_user_vocab(text, user_vocab):
    if not user_vocab:
        return text
    for spoken, correct in user_vocab.items():
        text = text.replace(spoken, correct)
    return text
```

In the `transcribe()` function, after abbreviation expansion:
```python
text = apply_user_vocab(text, load_user_vocab())
```

### Step 4.4: Create TrainingMode Component

**File:** `src/components/TrainingMode.tsx` (NEW)

Create a component that:
1. Renders the transcript with each word as a clickable `<span>`
2. On click, opens an inline input field to type the correction
3. On submit, calls `invoke('add_vocabulary_term', { spoken: originalWord, correct: newWord })`
4. Shows a list of all user corrections with delete capability

### Step 4.5: Add Training Mode Toggle to Store

Add to `appStore.ts`:
```typescript
trainingModeEnabled: boolean;
setTrainingModeEnabled: (enabled: boolean) => void;
```

### Validation Criteria
- [ ] User can click a word in the transcript to correct it
- [ ] Correction is saved to `user_vocab.json`
- [ ] Python worker loads user vocab on next transcription
- [ ] Corrections persist across app restarts

---

## TASK 5: Keyboard Shortcuts

**Goal:** Implement keyboard shortcuts per the architecture spec.

**Priority:** LOW

### Step 5.1: Create useKeyboardShortcuts Hook

**File:** `src/hooks/useKeyboardShortcuts.ts` (NEW)

```typescript
import { useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '../stores/appStore';

export function useKeyboardShortcuts() {
  const store = useAppStore();

  useEffect(() => {
    const handleKeyDown = async (e: KeyboardEvent) => {
      // Space - Toggle recording (only when not in a text input)
      if (e.code === 'Space' && !isTextInput(e.target)) {
        e.preventDefault();
        if (store.isRecording) {
          const text = await invoke<string>('stop_recording');
          store.setRecording(false);
          if (text) store.appendTranscript(text);
        } else {
          store.setTranscript('');
          await invoke('start_recording', { deviceId: store.selectedDevice });
          store.setRecording(true);
        }
      }

      // Escape - Clear transcript
      if (e.code === 'Escape') {
        store.setTranscript('');
      }

      // F2 - Toggle training mode
      if (e.code === 'F2') {
        e.preventDefault();
        store.setTrainingModeEnabled(!store.trainingModeEnabled);
      }

      // Ctrl+, - Toggle settings
      if (e.ctrlKey && e.key === ',') {
        e.preventDefault();
        store.setSettingsOpen(!store.settingsOpen);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [store]);
}

function isTextInput(target: EventTarget | null): boolean {
  if (!target) return false;
  const tag = (target as HTMLElement).tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}
```

### Step 5.2: Use in App.tsx

```typescript
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts';

export function App() {
  useKeyboardShortcuts();
  // ... rest of component
}
```

### Validation Criteria
- [ ] Space toggles recording (when not in text input)
- [ ] Escape clears transcript
- [ ] F2 toggles training mode
- [ ] Ctrl+, opens settings

---

## TASK 6: StatusBar and Audio Level Events

**Goal:** Add a status bar showing backend info and fix audio level meter to show real data.

**Priority:** LOW

### Step 6.1: Emit Audio Level Events from Rust

**File:** `src-tauri/src/audio/capture.rs`

In the `handle_audio_data` function, calculate RMS level and emit it:

```rust
// After converting samples to f32:
let rms = (samples_f32.iter().map(|s| s * s).sum::<f32>() / samples_f32.len() as f32).sqrt();
let level_percent = (rms * 100.0 * 5.0).min(100.0); // Scale up for visibility

// Emit to frontend (requires AppHandle - pass it through the closure)
// This requires modifying the function signature to accept an AppHandle
```

**Note:** This requires threading the `tauri::AppHandle` into the audio callback. The cleanest approach is to store it in `AudioCapture` and clone it into the closure.

### Step 6.2: Create StatusBar Component

**File:** `src/components/StatusBar.tsx` (NEW)

```typescript
import React, { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';

interface BackendInfo {
  runtime: string;
  device: string;
  model: string;
  ready: boolean;
}

export function StatusBar() {
  const [info, setInfo] = useState<BackendInfo | null>(null);

  useEffect(() => {
    invoke<BackendInfo>('get_backend_info').then(setInfo).catch(console.error);
    const interval = setInterval(() => {
      invoke<BackendInfo>('get_backend_info').then(setInfo).catch(console.error);
    }, 5000);
    return () => clearInterval(interval);
  }, []);

  return (
    <div className="flex items-center justify-between px-4 py-1.5 bg-bg-secondary border-t border-border-color text-xs text-text-tertiary">
      <div className="flex items-center gap-4">
        <span>{info?.runtime || 'Loading...'}</span>
        <span>{info?.model || ''}</span>
      </div>
      <div className="flex items-center gap-2">
        <div className={`w-2 h-2 rounded-full ${info?.ready ? 'bg-accent-success' : 'bg-accent-warning'}`} />
        <span>{info?.ready ? 'Model Ready' : 'Model Not Loaded'}</span>
      </div>
    </div>
  );
}
```

### Step 6.3: Add StatusBar to App.tsx

Add `<StatusBar />` at the bottom of the layout, after `<TranscriptionPanel />`.

### Validation Criteria
- [ ] StatusBar shows runtime, model name, and ready status
- [ ] Audio level meter responds to actual microphone input
- [ ] Status updates periodically

---

## TASK 7: Voice Activity Detection Integration

**Goal:** Replace fixed 20-second chunking with VAD-driven chunking that flushes on speech pauses.

**Priority:** MEDIUM

### Step 7.1: Upgrade VAD in Rust

**File:** `src-tauri/src/audio/vad.rs`

Replace the placeholder with a proper implementation:

```rust
use std::time::{Duration, Instant};

pub struct VoiceActivityDetector {
    silence_threshold: f32,
    silence_timeout: Duration,
    min_speech_duration: Duration,
    last_voice_time: Option<Instant>,
    is_speaking: bool,
    energy_buffer: Vec<f32>,
}

impl VoiceActivityDetector {
    pub fn new() -> Self {
        Self {
            silence_threshold: 0.015,
            silence_timeout: Duration::from_millis(1500),  // 1.5s silence = flush
            min_speech_duration: Duration::from_millis(500),
            last_voice_time: None,
            is_speaking: false,
            energy_buffer: Vec::with_capacity(100),
        }
    }

    /// Process a chunk of audio samples. Returns true if a silence gap was detected
    /// (meaning the buffer should be flushed for transcription).
    pub fn process_samples(&mut self, samples: &[f32]) -> bool {
        let rms = (samples.iter().map(|s| s * s).sum::<f32>() / samples.len().max(1) as f32).sqrt();

        self.energy_buffer.push(rms);
        if self.energy_buffer.len() > 100 {
            self.energy_buffer.remove(0);
        }

        let is_voice = rms > self.silence_threshold;

        if is_voice {
            self.last_voice_time = Some(Instant::now());
            self.is_speaking = true;
            return false;
        }

        // Check if silence has lasted long enough to trigger flush
        if self.is_speaking {
            if let Some(last_voice) = self.last_voice_time {
                if last_voice.elapsed() >= self.silence_timeout {
                    self.is_speaking = false;
                    return true; // Signal: flush the buffer now
                }
            }
        }

        false
    }

    pub fn reset(&mut self) {
        self.last_voice_time = None;
        self.is_speaking = false;
        self.energy_buffer.clear();
    }
}
```

### Step 7.2: Integrate VAD into Audio Callback

**File:** `src-tauri/src/audio/capture.rs`

Modify `handle_audio_data` to use VAD:

```rust
fn handle_audio_data<T: cpal::Sample>(
    data: &[T],
    is_recording: &AtomicBool,
    buffer: &Arc<Mutex<AudioBuffer>>,
    sender: &Option<Sender<PathBuf>>,
    vad: &Arc<Mutex<VoiceActivityDetector>>,
) {
    if !is_recording.load(Ordering::SeqCst) { return; }

    let samples_f32: Vec<f32> = data.iter().map(|s| s.to_float_sample()).collect();

    if let Ok(mut buf) = buffer.lock() {
        buf.add_samples(&samples_f32);

        // Check VAD: flush on silence OR on max chunk size
        let should_flush = if let Ok(mut v) = vad.lock() {
            v.process_samples(&samples_f32)
        } else {
            false
        };

        let path = if should_flush {
            buf.flush()
        } else {
            buf.get_chunk_if_ready()
        };

        if let Some(path) = path {
            if let Some(ref tx) = sender {
                let _ = tx.send(path);
            }
        }
    }
}
```

### Step 7.3: Add VAD to AudioCapture Struct

Add `vad: Arc<Mutex<VoiceActivityDetector>>` to `AudioCapture` and initialize it in `new()`.

### Validation Criteria
- [ ] Audio flushes when user pauses speaking (1.5s silence)
- [ ] Still flushes at 20s maximum even during continuous speech
- [ ] No words are cut in half at chunk boundaries

---

## TASK 8: Overlap Stitching

**Goal:** Prevent duplicate words at chunk boundaries by deduplicating overlapping transcription segments.

**Priority:** LOW

### Step 8.1: Add Stitching Logic to Python Worker

**File:** `python/inference_worker.py`

Add a function that compares the end of the previous transcription with the start of the new one:

```python
_last_transcript = ""

def stitch_transcripts(previous: str, current: str, overlap_words: int = 5) -> str:
    """Remove duplicate words at the boundary between two transcription chunks."""
    if not previous:
        return current

    prev_words = previous.split()
    curr_words = current.split()

    if not prev_words or not curr_words:
        return current

    # Look for overlap: check if the last N words of previous match the first N words of current
    for n in range(min(overlap_words, len(prev_words), len(curr_words)), 0, -1):
        if prev_words[-n:] == curr_words[:n]:
            return " ".join(curr_words[n:])

    return current
```

In the `transcribe()` function:
```python
global _last_transcript
text = stitch_transcripts(_last_transcript, text)
_last_transcript = text
```

### Validation Criteria
- [ ] No duplicate words appear at chunk boundaries
- [ ] Stitching handles edge cases (empty strings, single words)

---

## Updated App.tsx Layout (After All Tasks)

```typescript
import React from 'react';
import { TranscriptionPanel } from './components/TranscriptionPanel';
import { ControlBar } from './components/ControlBar';
import { SettingsPanel } from './components/SettingsPanel';
import { StatusBar } from './components/StatusBar';
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts';
import { useAppStore } from './stores/appStore';

export function App() {
  useKeyboardShortcuts();
  const { isRecording, backend, settingsOpen, setSettingsOpen, trainingModeEnabled } = useAppStore();

  return (
    <div className="h-screen flex flex-col bg-bg-primary">
      {/* Title bar */}
      <div className="flex items-center justify-between px-4 py-2 bg-bg-secondary border-b border-border-color">
        {/* ... existing title bar content ... */}
        <button onClick={() => setSettingsOpen(true)} title="Settings (Ctrl+,)">
          {/* gear icon */}
        </button>
      </div>

      {/* Main content */}
      <div className="flex-1 flex flex-col overflow-hidden">
        <ControlBar />
        <TranscriptionPanel />
      </div>

      {/* Status bar */}
      <StatusBar />

      {/* Overlays */}
      <SettingsPanel />
    </div>
  );
}
```

---

## Testing Checklist

### Critical Path (Tasks 1-2)
- [ ] `npm run build` succeeds without errors
- [ ] Start Recording calls backend and captures audio
- [ ] Stop Recording returns transcribed text
- [ ] Copy sends text to system clipboard
- [ ] Clear resets transcript to empty

### UI Completeness (Tasks 3-6)
- [ ] Settings panel opens and shows backend info
- [ ] Device selector works in settings
- [ ] Training mode allows word correction
- [ ] User vocabulary persists to disk
- [ ] Keyboard shortcuts work (Space, Escape, F2, Ctrl+,)
- [ ] Status bar shows model status

### Audio Intelligence (Tasks 7-8)
- [ ] VAD flushes on 1.5s silence pause
- [ ] No duplicate words at chunk boundaries
- [ ] 30-minute continuous dictation is stable

---

## Summary

Complete these eight tasks in order:

1. **Fix Frontend Imports** - CRITICAL: Fix broken Tauri 2.x API imports
2. **Fix ControlBar Logic** - CRITICAL: Make buttons call actual backend commands
3. **Settings Panel** - New component for configuration
4. **Training Mode** - User vocabulary correction workflow
5. **Keyboard Shortcuts** - Space, Escape, F2, Ctrl+, bindings
6. **StatusBar + Audio Level** - Backend status display and real audio levels
7. **VAD Integration** - Voice-driven chunking instead of fixed 20s
8. **Overlap Stitching** - Deduplicate words at chunk boundaries

Tasks 1-2 are blocking. Fix them first. Tasks 3-6 are independent. Tasks 7-8 polish the audio pipeline.

---

**End of Phase 3 Implementation Guide**
