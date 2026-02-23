# Remediation Plan: Radiology App

## Overview
This plan addresses critical bugs, security vulnerabilities, and logic errors identified during the comprehensive code review. The primary focus is on stabilizing the audio recording pipeline, securing the Python inference worker, and ensuring data integrity during transcription.

## 1. Critical Bug Fixes (Immediate Action)

### A. Renderer: Audio Recording Logic
**File:** `radiology-electron/src/renderer/src/hooks/useAudioRecorder.ts`
- **Issue:** Dead code and duplicate logic in `flushChunk`.
- **Fix:** 
  - Remove duplicate RMS calculation and silence check (Lines 165-171).
  - Remove unreachable/duplicate `catch` block (Lines 189-191).
  - **Correction:** Fix `startRecording` dependency array (remove `isRecording` to prevent infinite re-creation loops).

### B. Main Process: Temp File Management
**File:** `radiology-electron/src/main/index.ts`
- **Issue:** Race condition in `handleTranscribe` where temp files might not be deleted if the promise rejects or times out.
- **Fix:** 
  - Refactor `handleTranscribe` to use a `try/finally` block for robust file cleanup.
  - Ensure `unlinkSync` is called regardless of success or failure.

### C. Python Worker: Transcription Logic
**File:** `radiology-electron/python/inference_worker.py`
- **Issue:** Logic error in `stitch_transcripts` integration. `_last_transcript` is updated *before* stitching, causing the overlap check to compare the text against itself or incorrect history.
- **Fix:** Update `transcribe` function to perform stitching *before* updating `_last_transcript`.

## 2. Security Hardening

### A. Input Sanitization (ReDoS Prevention)
**File:** `radiology-electron/python/inference_worker.py`
- **Issue:** User vocabulary keys are used directly in regex compilation without escaping, allowing for potential Regex Denial of Service (ReDoS) or injection.
- **Fix:** 
  - Import `re`.
  - Use `re.escape()` on all user vocabulary keys before compiling regex patterns.
  - Enforce length limits on vocabulary terms.

### B. Dependency Management
**File:** `radiology-electron/python/requirements.txt`
- **Issue:** Unpinned dependencies (`>=`) pose reproducibility and security risks (supply chain attacks).
- **Fix:** Pin exact versions based on the currently working environment.
  ```text
  optimum-intel[openvino]==1.17.0
  transformers==4.40.0
  openvino==2024.0
  librosa==0.10.0
  numpy==1.24.0
  soundfile==0.12.0
  pyctcdecode==0.5.0
  ```

### C. IPC & File Security
**File:** `radiology-electron/src/main/index.ts`
- **Issue:** Predictable temp file names (`audio_${Date.now()}.wav`) and potential file collisions.
- **Fix:** Use `crypto.randomUUID()` or `crypto.randomBytes` for temp filenames.

## 3. Verification Plan

### Automated Testing
- **Unit Tests:** Run the newly created `radiology-electron/python/test_inference.py` to verify:
  - Stitching logic (overlap removal).
  - Vocabulary replacement (regex safety and correctness).
  - Abbreviation expansion.
- **Manual Verification:**
  - Record audio to verify no "stuttering" (duplicated text at boundaries).
  - Verify silence is correctly ignored (VAD).
  - Verify temp files are cleaned up from `userData/temp_audio/` after recording stops.

## 4. Execution Order

1.  **Apply Fixes to `inference_worker.py`** (Logic + Security).
2.  **Run `test_inference.py`** to confirm Python logic is sound.
3.  **Apply Fixes to `useAudioRecorder.ts`** (Cleanup).
4.  **Apply Fixes to `index.ts`** (Race condition + Security).
5.  **Pin `requirements.txt`**.
6.  **Full End-to-End Test**.
