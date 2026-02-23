# Radiology Transcriber - Comprehensive Code Review Plan

**Project:** Medical Voice Transcription Application  
**Technology Stack:** Tauri 2.x (Rust backend), React 18 + TypeScript (frontend), Python inference worker  
**Architecture:** Desktop application with IPC, audio capture, ML inference pipeline  
**Review Date:** 2026-01-31

---

## Project Overview

A Windows desktop application for real-time medical dictation transcription using Google MedASR model (105M parameters). Architecture includes:
- **Frontend:** React + TypeScript + Vite + Zustand state management
- **Backend:** Rust/Tauri 2.x with IPC commands
- **Inference:** Python worker with OpenVINO optimization
- **Audio:** cpal-based capture with VAD preprocessing
- **Model:** MedASR (OpenVINO IR format, INT8 quantized)

---

## Review Phases

### Phase 1: Static Analysis (Files + Configuration)
**Agent:** @security_reviewer + @auditor

**Scope:**
- [ ] TypeScript/React code correctness
- [ ] Rust code safety and correctness
- [ ] Python code quality
- [ ] Dead code detection
- [ ] Dependency hygiene (Cargo.toml, package.json, requirements.txt)
- [ ] Configuration issues (tsconfig, vite.config, tauri.conf)
- [ ] Secrets scanning
- [ ] License compliance

**Files to analyze:**
- `src/**/*.ts*` - All TypeScript/React files
- `src-tauri/src/**/*.rs` - All Rust source files
- `python/*.py` - Python scripts
- `*.{json,toml,ts,config.js}` - Configuration files

---

### Phase 2: Architecture Review
**Agent:** @sme_devops + @sme_api

**Scope:**
- [ ] Layering correctness (presentation vs business logic vs data access)
- [ ] Module boundaries and coupling
- [ ] IPC command design
- [ ] State management patterns
- [ ] Concurrency safety (mutex usage, thread safety)
- [ ] Error handling and failure modes
- [ ] Scalability constraints
- [ ] Resource cleanup patterns

---

### Phase 3: Security Review
**Agent:** @security_reviewer

**Scope:**
- [ ] Input validation on all IPC commands
- [ ] Path traversal vulnerabilities (file operations)
- [ ] Command injection (Python worker invocation)
- [ ] Audio device access security
- [ ] Clipboard security (PACS sanitization)
- [ ] Network exposure (even though offline)
- [ ] Supply chain (dependency vulnerabilities)
- [ ] Data persistence security (user vocabulary)

---

### Phase 4: Performance Review
**Agent:** @sme_devops

**Scope:**
- [ ] Algorithmic complexity (VAD, stitching, decoding)
- [ ] Memory allocation patterns (audio buffer management)
- [ ] I/O patterns (temp file creation, WAV writing)
- [ ] Startup costs (model loading, warmup)
- [ ] Long-running behavior (memory leaks, resource accumulation)
- [ ] Thread pool sizing and concurrency
- [ ] GPU/CPU inference optimization

---

### Phase 5: Operational Review
**Agent:** @sme_devops

**Scope:**
- [ ] Logging coverage (Rust log, Python logging)
- [ ] Error reporting and diagnostics
- [ ] Configuration management (user settings, persistence)
- [ ] Deployment assumptions (path structure, Python embedding)
- [ ] Cross-platform compatibility (Windows-first, Unix/macOS fallbacks)
- [ ] Recovery patterns (crash recovery, state restoration)

---

### Phase 6: Improvement Review
**Agent:** @sme_ui_ux + @sme_devops

**Scope:**
- [ ] Performance optimizations
- [ ] Usability improvements
- [ ] Feature gaps
- [ ] Technical debt
- [ ] Developer experience
- [ ] Code maintainability
- [ ] Testing gaps

---

## Deliverables

### Code Review Report
Comprehensive findings with:
- Issue classification (critical/high/medium/low)
- Root cause analysis
- Downstream risk assessment
- Specific code-level fixes
- Breaking change notes

### Remediation Roadmap
Prioritized list with:
- Clear ordering rationale
- Dependency chains
- Effort estimates
- Risk assessment

### Testing Strategy
- Unit test coverage gaps
- Integration test requirements
- E2E test scenarios
- Regression test recommendations
- Tooling recommendations (linters, formatters, SAST)

---

## Priority Classification

| Severity | Definition | Response Time |
|----------|------------|---------------|
| **CRITICAL** | Exploitable vulnerability, data loss, security breach | Immediate fix required |
| **HIGH** | Major functional issue, significant performance impact | Fix before release |
| **MEDIUM** | Non-critical bug, code smell, maintainability issue | Address in next sprint |
| **LOW** | Minor issue, cosmetic, enhancement request | Backlog |

---

## Execution Plan

1. **Approve plan** - Get user sign-off on scope
2. **Phase 1** - Static analysis (concurrent with file reading)
3. **Phase 2** - Architecture review
4. **Phase 3** - Security review
5. **Phase 4** - Performance review
6. **Phase 5** - Operational review
7. **Phase 6** - Improvement review
8. **Consolidate** - Combine findings
9. **Prioritize** - Create remediation roadmap
10. **Design testing** - Testing strategy and tooling

---

## Files Identified for Review

### TypeScript/React (12 files)
- `src/main.tsx`, `src/App.tsx`
- `src/components/*.tsx` (6 components)
- `src/hooks/*.ts` (3 hooks)
- `src/stores/appStore.ts`

### Rust (15+ files)
- `src-tauri/src/main.rs`, `src-tauri/src/lib.rs`
- `src-tauri/src/commands.rs`
- `src-tauri/src/state.rs`
- `src-tauri/src/audio/*.rs` (5 files)
- `src-tauri/src/inference/*.rs` (3 files)
- `src-tauri/src/clipboard_helper.rs`

### Python (1 file)
- `python/inference_worker.py`

### Configuration (8 files)
- `package.json`, `tsconfig.json`, `vite.config.ts`
- `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`
- `python/requirements.txt`
- `tailwind.config.js`, `postcss.config.js`

### Data Files (3 files)
- `data/vocabulary/abbreviations.json`
- `data/vocabulary/radlex-core.json` (placeholder)

---

## Known Issues (from Phase 3 Implementation Guide)

Per project documentation, the following issues are already known:
1. ControlBar.tsx imports from nontauri-apps/api/clipboard`
2. useAudio-existent `@.ts imports from non-existent `@tauri-apps/api/tauri`
3. ControlBar handleRecordToggle never calls `invoke()` - cosmetic only
4. TranscriptionPanel clear appends '' instead of resetting
5. Audio level meter never receives real data from backend
6. VAD not integrated into audio pipeline (placeholder only)
7. No overlap stitching between chunks
8. No user vocabulary system

These will be validated and expanded during the review.
