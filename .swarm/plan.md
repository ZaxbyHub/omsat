<!-- PLAN_HASH: 3vjij68b7yb5t -->
# Project: OMSAT-C (Operational Medicine Speech and Transcription - Clinical)
Swarm: local
Phase: 2 [IN PROGRESS] | Updated: 2026-02-23

---
## Phase 1: Rebranding and Critical Fixes [COMPLETE]

---
## Phase 2: Bundle Embedded Python Runtime (Air-Gapped) [COMPLETE]

**Goal**: Package a complete Python runtime with all ML dependencies into the Electron installer so the app works fully offline with zero internet access. This fixes the v1.0.2 production failure where no bundled Python exists and system Python lacks the required packages.

**Strategy**: Use Python's `venv` module to create a self-contained virtual environment at build time, install all dependencies into it via pip, then bundle the entire venv directory as an extraResource in electron-builder. The Electron main process resolves the bundled venv's Python executable at runtime.

**Root Causes Being Fixed**:
1. No Python interpreter bundled in installer (only scripts were copied)
2. System Python fallback has no ML dependencies installed
3. Worker exits silently because imports fail with no stderr output

### Pre-Implementation Note
The current `requirements.txt` is incomplete. The worker imports torch, transformers, optimum, optimum-intel but these are not listed. Task 2.1 fixes this.

### Tasks

- [x] 2.1: Fix `requirements.txt` to list ALL actual dependencies [SMALL]
- [x] 2.2: Create `scripts/bundle-python.js` build script [MEDIUM] (depends: 2.1)
- [x] 2.3: Update `electron-builder.yml` to include bundled Python runtime [SMALL] (depends: 2.2)
- [x] 2.4: Update `src/main/index.ts` Python resolution for bundled venv [MEDIUM] (depends: 2.3)
- [x] 2.5: Update `scripts/verify-backend-assets.js` to validate bundled runtime [SMALL] (depends: 2.2)
- [x] 2.6: Update `python/inference_worker.py` startup diagnostics [SMALL]
- [x] 2.7: Bump version to 1.0.3 in `package.json` [SMALL] (depends: 2.1-2.6)
- [x] 2.8: Build, validate installer, and test [MEDIUM] (depends: 2.7)

### Acceptance Criteria
- App starts successfully with bundled Python (no system Python dependency)
- Worker reports "Worker ready" within 60 seconds on Intel 13th gen i9
- No network access required during install or runtime
- Installer size is reasonable (< 2GB with models + Python runtime)
- System Python fallback still works if bundled Python is somehow missing
- All actual imports succeed from the bundled venv
