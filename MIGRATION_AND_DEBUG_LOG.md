# Migration & Debug Log: Radiology Transcriber (Electron)

**Date:** January 31, 2026
**Status:** UI Complete, Audio Pipeline Complete, Backend Crashing on Processor Type Check.

---

## 1. Project Context
We migrated from Tauri to **Electron** to resolve persistent UI layout issues and simplify the Python backend integration. The app is a local, offline medical transcription tool using OpenVINO and the `google/medasr` model.

### Architecture
- **Frontend:** React + Vite + Tailwind (Clinical Pro Theme).
- **Audio Capture:** Browser-native `MediaRecorder` / `AudioContext` (Hooks: `useAudioRecorder.ts`). Captures 16kHz Mono PCM, converts to WAV in JS, sends to backend via IPC.
- **Backend (Main Process):** Node.js (`src/main/index.ts`) manages a Python child process (`inference_worker.py`).
- **Inference Engine:** Python script using `openvino`, `optimum-intel`, and `transformers`.

---

## 2. Current Blocker: Python Worker Crash
The Python worker crashes during startup with:
```
TypeError: Received a WhisperFeatureExtractor for argument feature_extractor, but a Wav2Vec2FeatureExtractor was expected.
```

**Root Cause:**
- The `google/medasr` model uses a hybrid architecture: **Whisper-like feature extraction** (128-bin Mel Spectrograms) but **Wav2Vec2-like CTC decoding**.
- We patched `config.json` to say `model_type: "wav2vec2"` to bypass `AutoConfig` errors with the experimental `lasr_ctc` type.
- However, when we manually assemble `Wav2Vec2Processor(feature_extractor=WhisperFeatureExtractor(...), tokenizer=Wav2Vec2CTCTokenizer(...))`, the `Wav2Vec2Processor` class performs a runtime type check and rejects the `WhisperFeatureExtractor`.

**Solution Strategy:**
**Do not use a Processor class.** The Processor class is just a convenience wrapper. We should maintain `_feature_extractor` and `_tokenizer` as separate global variables in `inference_worker.py` and call them individually in the `transcribe()` function.

---

## 3. Implementation Details (What works)
- **Dependencies:** `transformers==4.46.0`, `optimum-intel`, `openvino`, `soundfile` (replaced librosa).
- **Model Files:** Located in `data/models/medasr-openvino`. Configs patched.
- **UI:** CSS Grid layout in `App.tsx` resolved all overlap issues.
- **IPC:** `window.electronAPI` bridge is fully functional.

## 4. Next Steps (For the next session)

### Priority 1: Fix `python/inference_worker.py`
1.  Remove `_processor` global variable.
2.  Add `_feature_extractor` and `_tokenizer` global variables.
3.  In `load_model()`:
    - Instantiate `WhisperFeatureExtractor` (manually or from pretrained).
    - Instantiate `Wav2Vec2CTCTokenizer`.
    - **DO NOT** create `Wav2Vec2Processor`.
4.  In `transcribe()`:
    - Replace `inputs = _processor(audio, ...)` with `inputs = _feature_extractor(audio, ...)`? 
      - *Note:* Check if `OVModelForCTC` expects `input_values` (raw audio) or `input_features` (spectrogram).
      - If `OVModelForCTC` was exported *with* preprocessing, it might expect raw audio.
      - *Check:* The `config.json` has `model_type: "lasr_ctc"`. If the OpenVINO model input layer is named `input_values`, it usually expects raw float audio. If `input_features`, it expects Mel.
      - *Investigation:* The error log implies we were trying to pass a Feature Extractor.
      - **CRITICAL:** If the OpenVINO model expects **Mel Spectrograms**, we use `feature_extractor(audio)`. If it expects **Raw Audio**, we just pass the numpy array (or use `Wav2Vec2FeatureExtractor`).
      - Given `processor_config.json` uses `LasrFeatureExtractor` (128 bins), it implies the model *graph* expects features? OR the `LasrProcessor` did the feature extraction *before* the model?
      - Usually `OVModel` wraps the model. If the model is just the transformer, it needs features.
      - **Action:** Try feeding features first. `inputs = _feature_extractor(audio, sampling_rate=16000, return_tensors="pt")`.

### Priority 2: Verify & Package
1.  Run `npm run dev`.
2.  Wait for "Ready" status.
3.  Test recording.
4.  Run `npm run build` to package for Windows.

---

## 5. File Locations
- **Worker:** `radiology-electron/python/inference_worker.py`
- **Main:** `radiology-electron/src/main/index.ts`
- **Frontend:** `radiology-electron/src/renderer/src/`
