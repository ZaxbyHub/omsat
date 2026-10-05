# Release Notes — OMSAT-C v1.0.23

**Release Date:** 2026-09-29
**Version:** 1.0.23
**Installer:** `OMSAT-C-1.0.23-setup.exe`

## Overview

OMSAT-C v1.0.23 is a correctness-and-truth release for the offline medical dictation
application: a reproducible offline-only build with SHA256-verified asset provisioning,
worker protocol v2 and lifecycle correctness, renderer state truth and dictation
integrity, fail-closed verification gates, a Windows+Ubuntu CI matrix, and a docs-truth
pass. The application remains fully offline — all processing is local, nothing is
downloaded at runtime, and assets are provisioned at build time on the build machine.

## What Changed

### Offline-only, reproducible build
- `npm run fetch-assets` provisions model binaries from an explicit source (air-gapped
  `--from <dir>` or dev-time `--url <base>`) only after SHA256 verification against the
  golden manifest in `models/MODEL_MANIFEST.md`; with no source it fails closed with no
  network side effect, and assets without a recorded hash are refused.
- The lockfile is tracked so a fresh clone can run `npm ci`; Node `>=20` is a declared
  engine floor; `RUNTIME_MANIFEST.md` describes the runtime bundle actually built
  (Python 3.11), and the unused ~970 MB Whisper bundle is no longer distributed — the
  runtime loads MedASR (sherpa-onnx primary, OpenVINO fallback) only.

### Worker protocol v2 and lifecycle correctness
- Correlated JSON envelopes, binary stdin audio framing, and structured status events
  between the main process and the Python inference worker.
- The worker exit path actually runs and no longer crashes on shutdown; the warmup flag
  is written once, atomically, only after successful warmup; the silent backend flip is
  emitted as a forwarded event; metrics ship as throttled envelopes, not log-only lines.
- Requests over 1 MiB are rejected before parsing; the previously dead log rotator runs;
  resampling uses exact-length polyphase filtering; spell-correction batches through
  SymSpell; lifecycle gains PID identity checks, Unix process groups, jittered backoff.

### Renderer state truth and dictation integrity
- Recording is a store-owned state machine that rejects re-entry; a failed microphone
  open can no longer leave a phantom "recording" state, and a late chunk result can no
  longer append into a cleared session; the documented 8-second chunk cadence is real.
- A busy backend retries the chunk visibly instead of dropping it; quiet chunks announce
  "skipped"; an unplugged or muted microphone stops recording with a visible notice.
- The StatusBar shows real backend/model/device info; the dead Decoding-Mode preference
  is removed; vocabulary IPC failures surface instead of rendering "0 corrections";
  transcript corrections locate the intended word occurrence before splicing.
- One Escape press can no longer wipe a session; dialogs trap focus and close on Escape;
  transcript/status regions meet an accessibility baseline; re-render churn drops.

### Correctness and cross-platform fixes
- Recording-pipeline race fixes (`flushChunk` returns a Promise, pending transcriptions
  tracked, log queue mutex-guarded, stdout listener leak closed, audio buffer bound
  enforced); Unix process cleanup, Linux microphone-permission guard, CRLF handling.

### Fail-closed verification gates
- The committed worker-hash pin matches the real hash and `inject-worker-hash.js --check`
  verifies it without writing; `dll-manifest.json` carries real interpreter-DLL hashes
  and unknown/missing/placeholder entries abort the build before packaging.
- `verify_models.py` checks the golden manifest by default; the asset gate is
  platform-honest and hash-enforces declared assets; `hotwords.txt` is generated from
  RadLex terms so the SymSpell hotword augmentation actually exists.

### CI matrix: Windows + Ubuntu
- A GitHub Actions matrix (windows-latest, ubuntu-latest) runs `npm ci`, per-project
  typechecks, the vitest and pytest suites, a fixture-byte asset-gate proof (install,
  tamper refusal, unknown-entry refusal), a bundle compile smoke, and the worker-protocol
  wire e2e on Windows; junit results upload, no secrets are used.
- The TypeScript gate is real for the first time (preload tree, configs, and renderer
  tests under the checker; 108 latent type errors paid down), and the Python suite is
  green and honest (collection bombs gone, replica tests import production, leaks closed).

### Documentation truth pass
- QA-era reports are marked SUPERSEDED by the 2026-09-23 exhaustive audit (tracker #26);
  PERFORMANCE.md is relabeled as a historical measurement record; stale QA artifacts are
  gone from the tree; these release notes were regenerated for v1.0.23.

## Security
- Electron 35.7.5 (ASAR integrity bypass fix, GHSA-vmqv-hx8q-j7mg); SHA256 verification
  for bundled Python DLLs; no stack traces in IPC errors; Zod validation and
  userData/temp containment checks on transcription requests; IPC sender validation,
  navigation guard, and `shell.openExternal` restricted to http(s).

## Removed
- Dead code: never-populated `AudioCache`/`ModelCache`, the feature-array reuse
  subsystem and `_stft_window` from the earlier performance work, and the orphaned
  `output_buffer` parameter of `extract_mel_features`; phantom dependencies that nothing
  imported, removed with the Whisper bundle.

## Installation and Verification
- Interactive: run `OMSAT-C-1.0.23-setup.exe`; silent: `.\OMSAT-C-1.0.23-setup.exe /S`.
  See `docs/INSTALLATION.md`, and `docs/UPGRADE_GUIDE.md` to upgrade an existing install.
- Verify the installer SHA256 against `radiology-electron/release/INSTALLER_MANIFEST.md`, emitted by
  `scripts/build_and_verify_installer.py` and `scripts/verify_installer.py` at build/verify time
  (builds after the 1.0.23 cut; the scripts read the version dynamically and fail loudly instead of
  falling back to a hard-coded one).

## Known Issues
- Code signing is not yet implemented (roadmap in `docs/CODE_SIGNING.md`); Windows
  SmartScreen may warn on first launch — choose "More info", then "Run anyway".

**Full changelog:** `CHANGELOG.md`
