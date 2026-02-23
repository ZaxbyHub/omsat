# Final Handoff Report: Radiology Transcriber (Electron)

**Date:** January 31, 2026
**Status:** App Runs, Backend Connected, Audio/Transcription Silent.

## 1. Current Situation
We successfully migrated from Tauri to Electron to fix UI layout issues. The app launches, the UI is perfect (Clinical Pro theme, CSS Grid), and the Python backend starts successfully ("Worker ready").

**Critical Issues Remaining:**
1.  **No Transcription:** Recording starts, but no text ever appears.
2.  **No Audio Visuals:** The waveform behind the record button is flat, meaning `audioLevel` in `useAudioRecorder` is likely staying at 0.
3.  **High Memory Usage:** `bun` (or the dev process) is consuming ~15GB RAM.

## 2. Root Cause Analysis (Suspected)

### Issue A: Audio Capture Failure (The Silent Waveform)
If the waveform is flat, the `ScriptProcessor.onaudioprocess` event is likely **not firing** or receiving silent buffers.
*   **Why?**
    *   **AudioContext State:** Even with `resume()`, if the user didn't interact with the page *before* the context was created, it might be suspended.
    *   **Microphone Selection:** We pass `deviceId` to `getUserMedia`, but if that ID is invalid or the permission is denied silently in Electron, we get no audio.
    *   **Process Isolation:** The `AudioContext` is running in the Renderer. Chrome sometimes blocks AudioContext if not initiated by a user gesture *inside* the click handler. We do this in `startRecording`, but `resume()` is async.

### Issue B: Transcription Pipeline
If no audio data is being captured, `flushChunk` sends empty or silence-filled buffers to the backend. The backend might be filtering them out (VAD) or processing silence.
*   **Backend Logs:** We need to see if "Processing audio..." appears in the Python logs. If not, the frontend isn't sending anything.

### Issue C: Memory Leak
15GB is abnormal.
*   **Frontend:** `useAudioRecorder` pushes chunks to `audioBufferRef.current`. If `flushChunk` fails or isn't called, this array grows indefinitely. 16kHz float32 isn't huge (64KB/sec), but if we are re-rendering the component in a loop (e.g. `setAudioLevel` triggering 60fps renders of the whole App), it could spike.
*   **Python:** MedASR is ~200MB. It shouldn't be 15GB.

## 3. Immediate Action Plan for Next LLM

### Task 1: Debug Audio Capture (Priority 1)
1.  **Verify Inputs:** In `src/renderer/src/hooks/useAudioRecorder.ts`, log the `inputData` max amplitude inside `onaudioprocess`.
    ```typescript
    const max = inputData.reduce((a, b) => Math.max(a, Math.abs(b)), 0);
    console.log('Audio Max:', max); // Is it 0?
    ```
2.  **Fix AudioContext:** Move `new AudioContext()` **inside** `startRecording`. Do not use a ref initialized at module level or effect level. Create it fresh on click. This guarantees it's linked to the user gesture.

### Task 2: Fix Memory Leak
1.  **Check Buffer Clearing:** Ensure `audioBufferRef.current = []` happens in `flushChunk`.
2.  **Optimize Visualizer:** `setAudioLevel` triggers a re-render. Ensure `AudioVisualizer` is `React.memo`-ized or that `setAudioLevel` is throttled (currently it runs on every audio process event? No, `onaudioprocess` runs frequently).
    *   *Correction:* `ScriptProcessor` size 4096 means it fires every ~0.25s. That's fine.

### Task 3: Verify IPC Transmission
1.  **Log Buffer Size:** In `flushChunk`, log `wavBuffer.byteLength`. Ensure it's not 44 bytes (header only).

## 4. File Map
*   **Frontend Audio Logic:** `src/renderer/src/hooks/useAudioRecorder.ts` **(FOCUS HERE)**
*   **Main IPC:** `src/main/index.ts` (Handle `transcribeAudio`)
*   **Python Worker:** `python/inference_worker.py` (Logs to `python/worker.log`)

## 5. Environment
*   **Run:** `npm run dev`
*   **Build:** `npm run build`
*   **Logs:** Check Electron DevTools Console AND Terminal Output AND `python/worker.log`.
