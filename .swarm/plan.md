<!-- PLAN_HASH: 3hnxzjrijccws -->
# OMSAT-C Packaged Startup Reliability
Swarm: paid
Phase: 1 [PENDING] | Updated: 2026-03-10T16:29:54.465Z

---
## Phase 1: Unify Startup State Paths [PENDING]
- [x] 1.1: Pass Electron userData path into the Python worker startup environment so packaged and development runs share one authoritative startup-state directory [SMALL]
- [ ] 1.2: Update Python startup-state path resolution to use the Electron-provided userData path for warmup flag persistence and related startup files [SMALL] (depends: 1.1) ← CURRENT
- [ ] 1.3: Add legacy startup-state migration so existing warmup flags in older app-data locations are detected or moved into the unified userData directory [SMALL] (depends: 1.2)

---
## Phase 2: Correct Readiness Classification [PENDING]
- [ ] 2.1: Fix main-process backend status reporting to treat readiness as completed startup state instead of Python worker process existence [SMALL]
- [ ] 2.2: Align renderer startup gating with the corrected backend readiness contract so the loading screen exits only on true ready or explicit failure states [SMALL] (depends: 2.1)

---
## Phase 3: Harden Startup Recovery [PENDING]
- [ ] 3.1: Validate startup-completion state before using it for first-run classification, including stale, partial, or legacy flag handling [SMALL] (depends: 1.3)
- [ ] 3.2: Refine startup timeout and failure transitions so broken startup state leads to explicit recovery messaging instead of indefinite initializing [SMALL] (depends: 2.2, 3.1)

---
## Phase 4: Verify Startup Behavior [PENDING]
- [ ] 4.1: Add targeted tests for unified warmup flag creation, first-run detection, and legacy flag migration behavior [SMALL] (depends: 1.3, 2.1)
- [ ] 4.2: Add targeted tests for backend readiness reporting and loading-state transitions after startup success and startup failure [SMALL] (depends: 2.2, 3.2)
