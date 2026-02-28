<!-- PLAN_HASH: 3vjij68b7yb5t -->
# Project: OMSAT-C (Operational Medicine Speech and Transcription - Clinical)
Swarm: local
Phase: 2 [IN PROGRESS] | Updated: 2026-02-28

---
## Phase 1: Rebranding and Critical Fixes [COMPLETE]

---
## Phase 2: Critical Regression Fix — Process-Spawning Bug [IN PROGRESS]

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

- [ ] 2.1: Fix broken indentation in load_model() — inference_worker.py [SMALL]
      Changes: restore 4-space indent on `if _model is not None:` (line 238);
               restore 8-space indent on `_model = OVModelForSpeechSeq2Seq.from_pretrained(` (line 366).
      Acceptance: `python -m py_compile inference_worker.py` exits 0;
                  `python -c "import ast; ast.parse(open('inference_worker.py').read()); print('AST OK')"` exits 0.
                  Note: full runtime test requires bundled model files; syntax validation is sufficient here.

- [ ] 2.2: Revert handleTranscribe() in main/index.ts — WAV temp file + JSON path [SMALL] (depends: 2.1)
      Changes: remove framePcmData() function definition entirely;
               remove framePcmData(audioBuffer) call and framedPcmData variable;
               remove pythonWorker.stdin.write(framedPcmData);
               restore: write audioBuffer to temp WAV file (async writeFile), send JSON
               `{"audio_path": tempFile}\n` on stdin, unlink temp file in finally block.
      Keep: backpressure (inFlightCount/MAX_IN_FLIGHT), timing logs, WAV header validation.
      Acceptance: stdin.write called with JSON string containing audio_path; finally block unlinks temp file.

- [ ] 2.3: Remove use_pcm branch from main loop in inference_worker.py [SMALL] (depends: 2.1)
      Changes: remove `use_pcm = data.get("use_pcm", False)` check from main loop;
               remove read_pcm_frame() function definition entirely;
               retain: audio_path WAV dispatch, error JSON for missing/invalid path.
      Acceptance: main loop contains no reference to `use_pcm` or `read_pcm_frame`.

- [ ] 2.4: Bump version to 1.0.12 in package.json [SMALL] (depends: 2.2, 2.3)

---
## Phase 3: Model Upgrade to Medical Whisper [PENDING]
(Blocked until Phase 2 regression is resolved and app is verified stable)
