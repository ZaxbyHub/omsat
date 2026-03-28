# Context
Swarm: lowtier
Project: Comprehensive Codebase QA Review — AI-Hardened Edition

## Overview
This is a deep QA audit of the existing codebase, NOT a feature build. The goal is to find every problem in shipped code and produce a comprehensive report.

**Previous Work Archived:**
- OMSAT-C Transcription Pipeline work has been archived to `.swarm/plan-archive/` and `.swarm/spec-archive/`
- This is NEW work per user instruction

## Audit Methodology
- **Serial-batched subagents**: 1–2 explorer agents at a time maximum
- **9 Check Groups**: Broken Code, Security, Cross-Platform, Docs Drift, AI Smells, Tech Debt, Performance, Test Quality, Supply Chain
- **AI-Priority checks**: Maximum scrutiny on statistically common LLM failure modes
- **Claim verification**: Extract → evidence lookup → contradiction test flow
- **No fixes until user review**: Report delivery only, await explicit instructions

## Threat Model
Assume code may be heavily LLM-assisted. Apply heightened skepticism to:
- "Plausible but wrong" logic
- Phantom/hallucinated dependencies
- Confident stubs with no real implementation
- Claimed-but-unimplemented features

## Check Groups Summary
1. **Broken/Incomplete Code**: Stubs, TODOs, dead branches, unused code
2. **Security**: Input validation, injection, secrets, auth, trust boundaries
3. **Cross-Platform**: Hardcoded paths, shell commands, platform assumptions
4. **Docs Drift**: Stale comments, claimed-vs-shipped mismatches
5. **AI Code Smells**: Structural smells, copy-paste, logic smells, context rot
6. **Tech Debt**: Circular deps, god functions, duplicated logic
7. **Performance**: Excessive I/O, blocking operations, missing caching
8. **Test Quality**: Weak assertions, mock-only tests, missing edge cases
9. **Supply Chain**: Phantom deps, typosquatting, cross-ecosystem confusion

## Finding Format
```
FINDING
  id: [scope]-[sequence]
  group: [1-9]
  severity: CRITICAL | MAJOR | MINOR
  file: <exact/relative/path.ext>
  line: <line number or range>
  title: <specific problem name>
  problem: <what is wrong>
  fix: <actionable remediation>
  evidence: <optional>
  claim_status: <optional>
  ai_pattern: <optional>
  size: S | M | L
END
```

## Phase 1: Codebase Inventory - COMPLETED

### Tech Stack Identified
- **Frontend**: Electron 34, React 18, Vite 6, TypeScript, Tailwind CSS, Zustand
- **Backend**: Python 3.13 worker with OpenVINO-optimized LASR-CTC model
- **Build**: electron-vite, electron-builder 25.1.8
- **Testing**: Vitest 4.0.18

### Dependency Inventory
**Node.js Dependencies (radiology-electron/package.json):**
- Production: @electron-toolkit/preload, @electron-toolkit/utils, electron-updater, python-shell, react, react-dom, winston, zustand
- Dev: TypeScript 5.7.3, Vite 6.0.11, Tailwind 3.4.17, electron-builder 25.1.8

**Python Dependencies (requirements.txt):**
- Core: numpy 2.2.6, scipy 1.17.0, soundfile 0.13.1
- ML: torch 2.9.1, transformers 4.46.0, optimum 2.1.0, optimum-intel 1.27.0
- OpenVINO: openvino 2025.4.0, openvino-tokenizers 2025.4.0.0
- Alternative: sherpa-onnx>=1.12.21
- Post-processing: symspellpy>=6.7.7

### Directory Layout
```
radiology-electron/
  src/
    main/         - Electron main process (TypeScript)
    preload/      - Preload scripts
    renderer/     - React frontend
    shared/       - Shared types/utilities
  python/         - Python inference worker
  scripts/        - Build/verification scripts
  resources/      - Static resources
models/           - AI model files
docs/             - Documentation
scripts/          - Build and verification scripts
tests/            - Test files
```

### Source File Count
- TypeScript/JavaScript: ~37 files in radiology-electron/src
- Python: ~43 files in radiology-electron/python

### Claims Extracted from Documentation
From RELEASE_NOTES.md and docs/:
1. **Performance Claims:**
   - First transcription latency: 1.78s (target <2s)
   - Warm inference: ~0.45s for 8s audio (target <0.5s)
   - Peak memory: ~95MB (target <100MB)
   - UI frame drop: <2%
   - Startup (cached): ~30s (target <60s)

2. **Feature Claims:**
   - Air-gapped deployment (no internet required)
   - HIPAA compliant (PHI never leaves workstation)
   - Windows 10/11 64-bit support
   - First launch: 5-10 minutes (OpenVINO compilation)
   - Subsequent launches: <60 seconds

3. **Security Claims:**
   - SHA256 checksums for all artifacts
   - Runtime integrity verification
   - Model file validation
   - No telemetry or analytics

### Trust Boundaries Identified
- HTTP: None (air-gapped)
- CLI: Python worker spawned via stdin/stdout
- Env vars: INFERENCE_BACKEND, various *_THREADS settings
- Files: Temp WAV files, model files, config files
- Subprocesses: Python inference_worker.py
- Auth: None (local-only application)

### Prior Audit Check
- No qa-report.md found
- No OPENCODE.md found
- No duplicate work risk

## Decisions
- Archive existing plan/spec: Completed 2026-03-27
- New QA audit work: Ingested and ready to begin
- Phase 1 inventory: Completed 2026-03-27
- QA report generated: Completed 2026-03-27 (60 findings: 4 CRITICAL, 18 MAJOR, 38 MINOR)
- Remediation plan created: Completed 2026-03-27 (6 phases, 24 tasks)

## Remediation Overview
**Scope:** Fix all 4 CRITICAL and 18 MAJOR findings from QA audit
**Phases:** 6 phases covering Infrastructure, Audio Processing, Cross-Platform, React, Audio Hooks, and Validation
**Estimated Effort:** 24 tasks across ~15 files

## Critical Findings to Fix
1. **infra-001**: package.json/package-lock.json version drift (1.0.22 vs 1.0.21)
2. **pyworker-001**: Audio tail handling stores entire chunk when shorter than tail_samples
3. **pyworker-002**: hf_home = '' disables HuggingFace cache, causes silent failures
4. **renderer-001**: Race condition in handleRecordToggle with no error handling

## Major Categories to Address
- **Audio Processing**: flushChunk async issues, buffer bounds, duplicate logic
- **React Stability**: useEffect cleanup, store subscriptions, interval leaks
- **Cross-Platform**: Windows Python search order, Unix path fallbacks
- **Error Handling**: Silenced errors, happy-path-only patterns

## Phase Metrics
- Phase 1 (Inventory): 5 tasks completed
- Phase 2-7 (Remediation): 24 tasks pending

## SME Cache
### security
- Verify every package against canonical registry
- Flag phantom dependencies as CRITICAL
- Check all trust boundaries for input validation

### cross-platform
- Hardcoded Unix paths are common AI failure mode
- Windows binary invocation often missing .cmd extension
- Shell command syntax differs across platforms

### ai-code-patterns
- "Confident stub": full signature, docstring, but no-ops or hardcoded return
- "Happy-path only": no handling for empty/null/error cases
- "Context rot": internally consistent but contradicts file conventions
- "Off-by-one": common in loops, slicing, pagination, date math

## Historical Lessons (from archived OMSAT-C work)
- Phase 5 (2026-03-14): Fixed progress passthrough pipeline and packaged-executable bugs
- Phase 4 (2026-03-13): Portable Python environment issues resolved
- Key lesson: Always bundle the REAL python.exe interpreter instead of relying on the venv launcher for self-contained, airgapped portable environments

## Agent Activity

| Tool | Calls | Success | Failed | Avg Duration |
|------|-------|---------|--------|--------------|
| read | 1904 | 1904 | 0 | 41ms |
| bash | 1280 | 1280 | 0 | 3182ms |
| edit | 603 | 603 | 0 | 2192ms |
| grep | 475 | 475 | 0 | 458ms |
| task | 362 | 362 | 0 | 116549ms |
| glob | 336 | 336 | 0 | 27ms |
| write | 92 | 92 | 0 | 1495ms |
| pre_check_batch | 76 | 76 | 0 | 2034ms |
| todowrite | 45 | 45 | 0 | 3ms |
| retrieve_summary | 45 | 45 | 0 | 3ms |
| lint | 37 | 37 | 0 | 2459ms |
| update_task_status | 37 | 37 | 0 | 44ms |
| save_plan | 22 | 22 | 0 | 7ms |
| test_runner | 21 | 21 | 0 | 4499ms |
| diff | 21 | 21 | 0 | 27ms |
| phase_complete | 15 | 15 | 0 | 27ms |
| imports | 10 | 10 | 0 | 5ms |
| invalid | 9 | 9 | 0 | 2ms |
| apply_patch | 6 | 6 | 0 | 182ms |
| declare_scope | 6 | 6 | 0 | 2ms |
| symbols | 4 | 4 | 0 | 1ms |
| evidence_check | 3 | 3 | 0 | 65ms |
| secretscan | 3 | 3 | 0 | 90ms |
| todo_extract | 2 | 2 | 0 | 2ms |
| check_gate_status | 2 | 2 | 0 | 2ms |
| write_retro | 2 | 2 | 0 | 4ms |
| skill | 1 | 1 | 0 | 35ms |
| checkpoint | 1 | 1 | 0 | 5ms |
| webfetch | 1 | 1 | 0 | 380ms |
