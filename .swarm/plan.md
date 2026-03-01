<!-- PLAN_HASH: 3vjij68b7yb5t -->
# Project: OMSAT-C (Operational Medicine Speech and Transcription - Clinical)
Swarm: local
Phase: 4 [COMPLETE] | Updated: 2026-03-01

---
## Phase 1: Rebranding and Critical Fixes [COMPLETE]

---
## Phase 2: Critical Regression Fix — Process-Spawning Bug [COMPLETE]

**Problem:** Launching OMSAT-C spawns dozens of Python processes immediately.

**Root Causes Identified:**
1. **SyntaxError (PRIMARY):** `if _model is not None:` at line 238 of inference_worker.py was
   de-indented from 4 spaces to column 0 during prior coder work. This puts `return` (line 239)
   at module level → `SyntaxError: 'return' outside function`. Worker cannot compile at all.
   Restart loop (MAX_RESTART_ATTEMPTS=5) fires immediately, spawning multiple Python processes.
2. **Second broken line:** `_model = OVModelForSpeechSeq2Seq.from_pretrained(` at line 366 was
   similarly de-indented to column 0 (should be 8 spaces inside try block) causing more cascading
   indentation errors downstream.
3. **Protocol mismatch (SECONDARY):** main/index.ts now sends raw binary PCM to Python stdin,
   but the worker's text-mode `for line in sys.stdin:` loop expects JSON. Mixing sys.stdin (text)
   and sys.stdin.buffer (binary) reads on Windows is fragile. Revert to WAV temp file + JSON path.

**Fix strategy:** Fix the two broken indentation lines (Task 2.1), then revert the IPC layer
in both main/index.ts (Task 2.2) and inference_worker.py (Task 2.3) to the proven
WAV file path protocol used in v1.0.10. Explicitly restore temp-file cleanup in the `finally`
block. Remove dead helper code (framePcmData, read_pcm_frame). Bump version (Task 2.4).
Keep all other Phase additions: backpressure, READY/PROGRESS messages, thread limits, AudioWorklet.

- [x] 2.1: Fix broken indentation in load_model() — inference_worker.py [SMALL]
      Changes: restore 4-space indent on `if _model is not None:` (line 238);
               restore 8-space indent on `_model = OVModelForSpeechSeq2Seq.from_pretrained(` (line 366).
      Acceptance: `python -m py_compile inference_worker.py` exits 0;
                  `python -c "import ast; ast.parse(open('inference_worker.py').read()); print('AST OK')"` exits 0.
                  Note: full runtime test requires bundled model files; syntax validation is sufficient here.

- [x] 2.2: Revert handleTranscribe() in main/index.ts — WAV temp file + JSON path [SMALL] (depends: 2.1)
      Changes: remove framePcmData() function definition entirely;
               remove framePcmData(audioBuffer) call and framedPcmData variable;
               remove pythonWorker.stdin.write(framedPcmData);
               restore: write audioBuffer to temp WAV file (async writeFile), send JSON
               `{"audio_path": tempFile}\n` on stdin, unlink temp file in finally block.
      Keep: backpressure (inFlightCount/MAX_IN_FLIGHT), timing logs, WAV header validation.
      Acceptance: stdin.write called with JSON string containing audio_path; finally block unlinks temp file.

- [x] 2.3: Remove use_pcm branch from main loop in inference_worker.py [SMALL] (depends: 2.1)
      Changes: remove `use_pcm = data.get("use_pcm", False)` check from main loop;
               remove read_pcm_frame() function definition entirely;
               retain: audio_path WAV dispatch, error JSON for missing/invalid path.
      Acceptance: main loop contains no reference to `use_pcm` or `read_pcm_frame`.

- [x] 2.4: Bump version to 1.0.12 in package.json [SMALL] (depends: 2.2, 2.3)

---
## Phase 3: Model Upgrade to LASR-CTC (medasr-openvino) [COMPLETE]

**Goal:** Replace the Whisper seq2seq model with the new LASR-CTC encoder-only model (`medasr-openvino`).
The new model uses a fundamentally different inference pipeline: single OV IR file, custom mel features,
CTC greedy decode. No dependency changes — all existing packages remain; only `inference_worker.py` changes.

**Architecture delta:**
- Old: `OVModelForSpeechSeq2Seq` + `AutoProcessor` + `model.generate()` → `processor.batch_decode()`
- New: `openvino.Core` + `PreTrainedTokenizerFast` + direct OV infer → CTC greedy decode

**Model files (`data/models/medasr-openvino/`):**
- `openvino_model.xml/.bin` — single encoder-only IR (input: `"input_features"` shape `[1,-1,128]`)
- `tokenizer.json` — HF fast tokenizer, blank=`<epsilon>`=id 0, vocab_size=512
- No attention mask input (XML has one input only)

- [x] 3.1: Update MODEL_ID + MODEL_DIR constants; add `_tokenizer = None` and
      `_model_needs_attention_mask = False` globals — `inference_worker.py` [SMALL]
      Changes:
        - Line 86: `MODEL_ID = "medasr-openvino"` (was `"Johnyquest7/whisper-small-finetuned-medical3"`)
        - Line 87: `MODEL_DIR = Path(__file__).parent.parent / "data" / "models" / "medasr-openvino"` (was `whisper-small-medical3-ov`)
        - After line 72 (`_processor = None`): add `_tokenizer = None` and `_model_needs_attention_mask = False`
      Acceptance:
        - `python -m py_compile inference_worker.py` exits 0
        - `_tokenizer` and `_model_needs_attention_mask` appear as globals
        - MODEL_DIR points to `medasr-openvino`

- [x] 3.2: Add `_build_mel_filter_bank()` and `extract_mel_features()` helper functions
      immediately after the constants block (after ABBREV_PATH line ~88), before `get_user_vocab_path()`
      — `inference_worker.py` [SMALL]
      Changes:
        - Insert `import numpy as np` in the imports section (top of file, if not already present)
        - Insert `import scipy.signal as _sps` near top imports
        - Insert `_mel_filter_bank = None` module-level cache variable after globals
        - Insert `_build_mel_filter_bank(sr, n_fft, n_mels, fmin, fmax)` — returns `(n_mels, n_fft//2+1)` triangular mel filter bank (numpy, no librosa)
        - Insert `extract_mel_features(audio)` — uses scipy.signal.stft → mel filter bank → log → returns `(1, T, 128)` float32
      Spec:
        ```python
        def _build_mel_filter_bank(sr=16000, n_fft=512, n_mels=128, fmin=0.0, fmax=8000.0):
            # mel-frequency conversion helpers
            def hz_to_mel(f): return 2595.0 * np.log10(1.0 + f / 700.0)
            def mel_to_hz(m): return 700.0 * (10.0 ** (m / 2595.0) - 1.0)
            mel_min, mel_max = hz_to_mel(fmin), hz_to_mel(fmax)
            mel_points = np.linspace(mel_min, mel_max, n_mels + 2)
            hz_points = mel_to_hz(mel_points)
            bin_points = np.floor((n_fft + 1) * hz_points / sr).astype(int)
            n_freqs = n_fft // 2 + 1
            fb = np.zeros((n_mels, n_freqs), dtype=np.float32)
            for m in range(1, n_mels + 1):
                f_m_minus, f_m, f_m_plus = bin_points[m-1], bin_points[m], bin_points[m+1]
                for k in range(f_m_minus, f_m):
                    if f_m != f_m_minus:
                        fb[m-1, k] = (k - f_m_minus) / (f_m - f_m_minus)
                for k in range(f_m, f_m_plus):
                    if f_m_plus != f_m:
                        fb[m-1, k] = (f_m_plus - k) / (f_m_plus - f_m)
            return fb

        def extract_mel_features(audio: np.ndarray) -> np.ndarray:
            global _mel_filter_bank
            if _mel_filter_bank is None:
                _mel_filter_bank = _build_mel_filter_bank()
            _, _, Z = _sps.stft(audio, fs=16000, nperseg=400, noverlap=240, nfft=512, boundary=None, padded=False)
            mag = np.abs(Z)                                    # (257, T)
            mel_spec = _mel_filter_bank @ mag                  # (128, T)
            log_mel = np.log(np.clip(mel_spec, 1e-10, None))  # (128, T)
            return log_mel.T[np.newaxis, :, :].astype(np.float32)  # (1, T, 128)
        ```
      Acceptance:
        - `python -m py_compile inference_worker.py` exits 0
        - Both functions defined at module level

- [x] 3.3: Add `ctc_greedy_decode()` helper function immediately after `extract_mel_features()`
      — `inference_worker.py` [SMALL] (depends: 3.2)
      Changes:
        - Insert `ctc_greedy_decode(logits, tokenizer)` function
      Spec:
        ```python
        def ctc_greedy_decode(logits: np.ndarray, tokenizer) -> tuple:
            arr = logits[0]  # (T, 512)
            max_vals = arr.max(axis=-1, keepdims=True)
            e = np.exp(arr - max_vals)
            probs = e / e.sum(axis=-1, keepdims=True)  # (T, 512)
            ids = probs.argmax(axis=-1)                # (T,) — blank_id = 0
            prev = None; tokens = []
            for i in ids:
                if i == 0 or i == prev:
                    prev = i
                    continue
                tokens.append(int(i))
                prev = i
            text = tokenizer.decode(tokens, skip_special_tokens=True).strip()
            non_blank = ids != 0
            confidence = float(probs.max(axis=-1)[non_blank].mean()) if non_blank.any() else 0.0
            return text, confidence
        ```
      Acceptance:
        - `python -m py_compile inference_worker.py` exits 0

- [x] 3.4: Update `load_model()` — replace OVModelForSpeechSeq2Seq + AutoProcessor imports/usage
      with `openvino.Core` + `PreTrainedTokenizerFast`; set `_tokenizer`; keep ov_config,
      CACHE_DIR logic, warmup, READY message — `inference_worker.py` [SMALL] (depends: 3.1)
      Changes:
        - Replace `from optimum.intel import OVModelForSpeechSeq2Seq` import with `from openvino import Core as _OVCore`
        - Replace `from transformers import AutoProcessor` with `from transformers import PreTrainedTokenizerFast`
        - Update `global _model, _processor` → `global _model, _processor, _tokenizer`
        - Replace `if _model is not None: return` → `if _model is not None and _tokenizer is not None: return`
        - Remove AutoProcessor loading block; add:
          `_tokenizer = PreTrainedTokenizerFast(tokenizer_file=str(MODEL_DIR / "tokenizer.json"))`
        - Replace `OVModelForSpeechSeq2Seq.from_pretrained(...)` with:
          ```python
          core = _OVCore()
          compiled = core.compile_model(
              model=str(MODEL_DIR / "openvino_model.xml"),
              device_name="CPU",
              config=ov_config
          )
          _model = compiled
          ```
        - Warmup call: replace `_model.generate(...)` warmup with direct OV infer warmup:
          ```python
          dummy = np.zeros((1, 100, 128), dtype=np.float32)
          _ = _model({"input_features": dummy})
          ```
        - Keep: PROGRESS messages, ov_config dict (same keys), CACHE_DIR conditional block,
          has_xml/has_bin checks, timing logs, READY JSON output
        - Update docstring to reflect LASR-CTC model
      Acceptance:
        - `python -m py_compile inference_worker.py` exits 0
        - `_tokenizer` set after load
        - No reference to `OVModelForSpeechSeq2Seq` or `AutoProcessor` in load_model()

- [x] 3.5: Update `transcribe()` inference pipeline — replace Whisper generate() path with
      LASR CTC pipeline — `inference_worker.py` [SMALL] (depends: 3.2, 3.3, 3.4)
      Changes:
        - Update guard: `if _tokenizer is None or _model is None:` (was `_processor is None or _model is None`)
        - Remove: `inputs = _processor(audio, sampling_rate=16000, return_tensors="pt").input_features`
        - Remove: `torch.no_grad()` context and any `import torch` within transcribe()
        - Remove: `_model.generate(...)` call and `_processor.batch_decode(...)` call
        - Remove: `scores` / `num_beams` / `beam_search_output` logic
        - Add: `features = extract_mel_features(audio)`
        - Add: `result = _model({"input_features": features}); logits = result[0]`
        - Add: `text, confidence = ctc_greedy_decode(logits, _tokenizer)`
        - Keep: audio loading (sf.read + resample + stereo-to-mono), overlap handling
          (`_last_audio_tail`, 0.5s prepend), post-processing (stitch_transcripts,
          abbreviations, vocab), error codes, backpressure, timing logs, pcm_data parameter
        - `num_beams` from decoding_config: silently ignore (greedy only — no beam search in CTC)
      Acceptance:
        - `python -m py_compile inference_worker.py` exits 0
        - No reference to `_processor`, `torch.no_grad`, `model.generate`, `batch_decode`
          in the updated transcribe() body
        - `ctc_greedy_decode` called with `_model` result

- [x] 3.6: Bump version 1.0.12 → 1.0.13 in package.json [SMALL] (depends: 3.5)

---
## Phase 4: Robust Error Handling & File Safety [COMPLETE]

**Goal:** Harden error handling and file I/O safety to prevent silent failures on air-gapped machines with corrupted/missing model files, and eliminate path-traversal vulnerabilities.

**Motivation:** After LASR-CTC model upgrade (Phase 3), users on air-gapped machines may encounter corrupted model downloads or missing files without clear diagnostic feedback. Additionally, temp file creation has no path sanitization, creating security and data-integrity risks.

**Scope:** Four focused tasks targeting robustness without major refactors. Defer heavy performance optimization to Phase 5.

- [x] 4.1: Add model file validation + graceful error messages in load_model() [SMALL]
      Changes:
        - Verify `openvino_model.xml` and `openvino_model.bin` exist and are non-zero size
        - Verify `tokenizer.json` exists and is valid JSON
        - If any check fails: log error, display user-friendly dialog, gracefully abort model loading without crashing
        - Return early with error code to Electron main process
      Acceptance:
        - Model files checked before load attempt ✅
        - Validation errors logged and reported to user ✅
        - No uncaught exceptions on missing/corrupted files ✅
      Status: COMMITTED (b1cd617) | Tests: 8 verify + 9 adversarial (17/17 PASS)

- [x] 4.2: Sanitize temp WAV file paths (main/index.ts) to prevent path traversal [SMALL]
      Changes:
        - Replace arbitrary temp filename generation with UUID-based names: `omsat_${uuidv4()}.wav`
        - Add path validation: assert temp file path is within `os.tmpdir()` before writing
        - Add filename whitelist check: allow only `[a-zA-Z0-9_-.]` in final filename
        - Remove any path components from user-supplied data before constructing file path
      Acceptance:
        - Temp file path is predictable and sanitized ✅
        - Path-traversal attempts (`../`, `../../`, drive letters) rejected ✅
        - Tests pass: `test_temp_file_path_sanitization.ts` ✅
      Status: COMMITTED (db284a2) | Tests: 6 verify + 20 adversarial (26/26 PASS)

- [x] 4.3a: Add TypeScript interfaces for Electron/Worker JSON contract [SMALL]
      Changes:
        - Define shared types for worker response shape (text, confidence, latency_ms, code, error)
        - Define shared types for transcription request shape (audio_path, decoding_config)
        - Export from `src/shared/types.ts` or similar
        - Update `main/index.ts` IPC handler signatures to reference these types
      Acceptance:
        - TypeScript types compile without errors ✅
        - Main process handlers use typed interfaces ✅
        - Types are exported and reusable ✅
      Status: COMMITTED (a11f5cd) | Build: ✅ (import path corrected)

- [x] 4.3b: Implement runtime validation (Electron ↔ Worker contract) [SMALL]
      Changes:
        - Add runtime schema validation in worker's `main()` loop using basic checks (dict keys, type assertions)
        - If validation fails: emit error JSON and skip inference (return error code to Electron)
        - Add runtime validation in Electron main process IPC handler: check worker response has expected keys
        - If validation fails: log warning, fall back to empty transcription
      Acceptance:
        - Contract mismatch detected at runtime (not silent) ✅
        - Both sides emit errors on mismatch ✅
        - Tests pass: `test_contract_validation.ts` and `test_worker_contract.py` ✅
      Status: COMMITTED (60e5b68) | Tests: 10 verify + 8 adversarial (18/18 PASS)

- [x] 4.4: Bump version 1.0.13 → 1.0.14 in package.json [SMALL]
      Changes:
        - Update `package.json` version field from `"1.0.13"` to `"1.0.14"`
        - Fix import path in main/index.ts: `./shared/types` → `../shared/types`
      Acceptance:
        - Version string updated ✅
        - Build passes with import fix ✅
        - Reviewer approves change ✅
      Status: COMMITTED (28dd1ee)


---
## Phase 5: Performance Optimization [PLANNED]

**Goal:** Reduce inference latency, memory, and startup time after Phase 4's robustness work so that v1.0.15 delivers snappier transcription and a responsive UI before packaging.

**Sequencing:** Option A selected — Phase 5 executes immediately after Phase 4 and completes before Phase 6 begins.

- [ ] 5.1: Cache load-time helpers + warmup in `inference_worker.py` [SMALL]
      Changes:
        - Build `_mel_filter_bank` and the Hann window once inside `load_model()` so `extract_mel_features()` no longer recomputes them
        - Invoke `load_model()` on worker startup, warm up with a small dummy input, and log `WARMUP_MS` before emitting READY
        - Keep warmup errors non-fatal: report via structured JSON but keep the worker alive for later requests
      Dependencies: Phase 4 complete
      Acceptance:
        - `_mel_filter_bank` exists before the first transcription, `extract_mel_features()` reuses the cached arrays
        - Worker logs `WARMUP_MS` and emits READY within <2 s on a 10th-gen i5 baseline
        - Startup tests show warmup failure produces JSON warning yet the process stays alive for subsequent requests

- [ ] 5.2: Feature extraction pool + decode optimization in `inference_worker.py` [SMALL]
      Changes:
        - Pre-allocate a pool of `(1, T, 128)` buffers and hand them to `extract_mel_features()`, releasing them even when exceptions occur
        - Rewrite `ctc_greedy_decode()` to use `np.argmax`/vectorized blank-collapse with an early exit when confidence stays below 0.1
      Dependencies: 5.1
      Acceptance:
        - Pool hit rate >90% during benchmark and falls back to on-demand allocation if pool acquisition fails (logs a warning)
        - Peak memory for repeated transcriptions stays below 100 MB and unit tests confirm no leaks
        - Decode latency for 30 s audio stays <5 ms and returns the same text/confidence as the baseline implementation

- [ ] 5.3: Profile OpenVINO inference + tune `ov_config` [MEDIUM]
      Changes:
        - Add `scripts/profile_inference.py` that measures latency for mel lengths T=50/100/200/400 and records the table
        - Tune `ov_config` (CPU threads, throughput streams) and expose an `OV_CONFIG_MODE` env var to revert to the previous configuration if a regression is detected
        - Document the profiling results inside `PERFORMANCE.md` for record keeping
      Dependencies: 5.1
      Acceptance:
        - The profiling script runs in CI and logs latency for the four target frame sizes
        - The tuned `ov_config` improves inference time by at least 10% on 4-core hardware without regressing on 2-core hardware
        - Setting `OV_CONFIG_MODE=baseline` restores the pre-tuned configuration and is covered by regression tests

- [ ] 5.4: Harden `handleTranscribe()` for UI responsiveness [SMALL]
      Changes:
        - Replace any remaining synchronous FS work in `handleTranscribe()` with `async/await` (e.g., `writeFile`, `unlink`) and ensure the IPC handler uses `ipcMain.handle`
        - Emit `PROGRESS` messages every 2 s when transcription takes longer than 10 s so the renderer can update UI without blocking
      Dependencies: 5.1, 5.2, 5.3
      Acceptance:
        - Main-thread blocking time stays <10 ms per IPC round-trip during transcription
        - Renderer stress test (5 min) shows ≤2% of frames dropped, and `PROGRESS` messages arrive every 2 s without blocking

- [ ] 5.5: Benchmark suite + performance report [MEDIUM]
      Changes:
        - Add Python/TypeScript benchmark scripts (`scripts/benchmark_phase5.py`, `src/main/benchmark.test.ts`) that measure startup latency, per-request latency, and memory usage
        - Author `PERFORMANCE.md` detailing the before/after numbers (startup <2 s, warm run <0.5 s, memory <100 MB, UI drop rate ≤2%) and remaining optimization ideas
      Dependencies: 5.1, 5.2, 5.3, 5.4
      Acceptance:
        - Benchmark scripts execute on CI and report the target metrics (first transcription <1 s, warm requests <0.5 s, memory <100 MB, UI drop rate ≤2%)
        - `PERFORMANCE.md` is committed with the numbers and a summary of the remaining latency/memory gaps

- [ ] 5.6: Version bump to 1.0.15 [SMALL]
      Changes:
        - Update `package.json`, README badges, and release notes to version 1.0.15 after the previous tasks complete
      Dependencies: 5.5
      Acceptance:
        - `package.json` and release documentation show 1.0.15, and the changelog entry explains the Phase 5 improvements
        - QA gates (lint, build, tests) pass against the new version before tagging

---
## Phase 6: Deployment & Distribution [PLANNED]

**Goal:** Package OMSAT-C (v1.0.15 after Phase 5) as a Windows NSIS installer that bundles the portable Python runtime, models, and documentation for air-gapped clinical deployments.

**Sequencing:** Starts after Phase 5 completes (Option A serial plan). Code signing is deferred until future phases; see 6.7 for documentation.

- [ ] 6.1: Verify portable Python runtime bundle [MEDIUM]
      Changes:
        - Audit `python-runtime/` for `python313.exe`, DLLs, and the site-packages required by the worker
        - Add `scripts/verify_runtime.py` and `RUNTIME_MANIFEST.md` listing files, versions, and expected sizes
        - Run `python.exe --version` and smoke-test imports (openvino, numpy, scipy, librosa, transformers)
      Dependencies: Phase 5 complete
      Acceptance:
        - Verification script reports all expected files with non-zero size and logs their versions
        - Runtime manifest documents dependency versions and hardware constraints
        - Smoke tests succeed on air-gapped CI agents

- [ ] 6.2: Package model files + manifest [SMALL]
      Changes:
        - Consolidate `data/models/medasr-openvino/`, `data/vocabulary/`, and the optional Whisper backup under a versioned directory and record SHA256 in `models/MODEL_MANIFEST.md`
        - Add `scripts/verify_models.py` to validate file existence, JSON/XML syntax, and checksums
      Dependencies: Phase 5 complete
      Acceptance:
        - Model manifest includes sizes and SHA256 for every shipped file
        - Verification script passes for tokenizer JSON, vocabulary files, and OpenVINO XML/BIN pairs

- [ ] 6.3: Configure electron-builder NSIS installer [MEDIUM]
      Changes:
        - Update `electron-builder.yml` or `package.json` build settings to target NSIS with default install path, icons, and include `python-runtime/` plus the verified models
        - Add `npm run build:installer` that copies `out/`, `python-runtime/`, `data/`, and `python/inference_worker.py` into the installer
      Dependencies: 6.1, 6.2
      Acceptance:
        - `npm run build:installer` produces `OMSAT-C-1.0.15-setup.exe` under `dist/`
        - The installer archive contains the runtime, models, worker script, and documented metadata

- [ ] 6.4: Verify installer integrity [SMALL]
      Changes:
        - After NSIS completes, compute the SHA256 of the generated installer, save it in `INSTALLER_MANIFEST.md`, and ensure the checksum matches a stored value before releasing
      Dependencies: 6.3
      Acceptance:
        - Installer hash is recorded, verified, and stored in `dist/installer.sha256`
        - CI fails if the checksum disagrees or if the binary is missing

- [ ] 6.5: Validate installation + air-gapped scenario [MEDIUM]
      Changes:
        - Create `scripts/test_install.ps1` that runs the installer silently (`/S`), performs file checks, launches the app, and closes it cleanly
        - Execute the script on an isolated Windows VM (no internet) and run a short transcription using bundled models
        - Document the install/test steps in `docs/INSTALLATION.md`
      Dependencies: 6.4
      Acceptance:
        - Silent install exits 0, all expected files exist, and the app logs READY without external network access
        - Air-gapped transcription (pre-recorded WAV) finishes successfully and within 5 min of install

- [ ] 6.6: Implement clean uninstaller & upgrade path [SMALL]
      Changes:
        - Ensure the NSIS uninstaller removes the install directory, Start Menu shortcuts, registry entries, and leaves user data alone
        - Provide upgrade instructions (close running app, run new installer, migrate data) and capture them in `docs/UPGRADE_GUIDE.md`
      Dependencies: 6.5
      Acceptance:
        - Uninstaller deletes shipped files/registry entries but preserves user data directories
        - Upgrade from v1.0.14 to v1.0.15 completes without data loss and logs the transition

- [ ] 6.7: Document code signing & future security plan [SMALL]
      Changes:
        - Add a section to the deployment docs explaining that signing is deferred, outline the certificate requirements, and list the commands (`signtool sign`, etc.) needed when a cert becomes available
      Dependencies: 6.5
      Acceptance:
        - Documentation clearly states the decision to skip signing for this release and outlines the steps for future signing

- [ ] 6.8: Publish user/installer docs [SMALL]
      Changes:
        - Create or refresh `docs/INSTALLATION.md`, `docs/USER_GUIDE.md`, `docs/ADMIN_GUIDE.md`, and `docs/CHANGELOG.md`
      Dependencies: 6.5
      Acceptance:
        - Guides cover installation, transcription workflow, admin deployment tips, and change history entries for Phases 1-6

- [ ] 6.9: Release build + distribution prep [MEDIUM]
      Changes:
        - Run `npm run verify-assets`, `npm run build`, `npm run build:installer`, collect `dist/installer.sha256`, and capture the installer size (<1.5 GB)
        - Draft release notes (`RELEASE_NOTES.md`) summarizing each phase, benchmark wins, and air-gapped steps; create GitHub release tag `v1.0.15` with artifacts
      Dependencies: 6.5, 6.7, 6.8
      Acceptance:
        - Release assets (installer, README, docs, checksums) are uploaded to GitHub, release notes describe the air-gapped workflow, and the installer size stays under 1.5 GB

- [ ] 6.10: Final QA + version check [SMALL]
      Changes:
        - Run the full QA gate (lint/build/tests), verify `package.json` is 1.0.15, tag the release, and note the summary in `.swarm/evidence/`
      Dependencies: 6.9
      Acceptance:
        - All QA gates pass, the version/tag match 1.0.15, and a release summary is recorded

