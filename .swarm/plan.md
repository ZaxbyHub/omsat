<!-- PLAN_HASH: x7tkb837h656 -->
# OMSAT-C Transcription Pipeline Bug Fixes
Swarm: lowtier
<<<<<<< Updated upstream
<<<<<<< Updated upstream
Phase: 1 [IN PROGRESS] | Updated: 2026-03-15T00:47:03.137Z
=======
Phase: 1 [IN PROGRESS] | Updated: 2026-03-15T00:45:23.013Z
>>>>>>> Stashed changes
=======
Phase: 1 [IN PROGRESS] | Updated: 2026-03-15T00:45:23.013Z
>>>>>>> Stashed changes

---
## Phase 1: Critical Pipeline Fixes [IN PROGRESS]
- [ ] 1.1: Remove double-overlap bug: delete audio tail handling from run_inference() (lines 2676-2683) since transcribe() already manages _last_audio_tail. This prevents tail being prepended twice on OpenVINO backend. SAFETY: Create git stash before editing. [SMALL] ← CURRENT
- [ ] 1.2: Fix buffer pool tracking: replace id()-based pool membership with explicit marker attribute. Add buffer._from_pool = True when creating pool buffers. Update _acquire_feature_buffer() to preserve marker. Update _release_feature_buffer() to check buffer._from_pool instead of id(buffer). AUDIT: Search all id(buffer usages and update. [SMALL] (depends: 1.1)
- [ ] 1.3: Fix batch_compiled KeyError: change 'if wrong not in batch_compiled' to 'if wrong.lower() not in batch_compiled' and 'batch_compiled[wrong]' to 'batch_compiled[wrong.lower()]'. This ensures lookup key matches cache key format. [SMALL] (depends: 1.2)
- [ ] 1.4: Remove dead code in apply_user_vocab: delete all code after the first 'return text' at line 2458 (lines 2459-2498, approximately 40 lines of duplicated logic). Run lint to verify no syntax issues. [SMALL] (depends: 1.3)

---
## Phase 2: Medium Priority Fixes [PENDING]
- [ ] 2.1: Fix _load_tokenizer undefined import: function uses PreTrainedTokenizerFast without local import. OPTIONS: A) Add import at function start, B) Remove orphaned function if not called anywhere. [SMALL] (depends: 1.4)
- [ ] 2.2: Increase sherpa thread utilization: change SHERPA_NUM_THREADS default from 2 to min(4, os.cpu_count() or 2). This improves 11th-gen i5 core usage. [SMALL] (depends: 1.4)

---
## Phase 3: Minor Improvements [PENDING]
- [ ] 3.1: Make stitch_transcripts redundant_phrases configurable: add redundant_phrases parameter with default None. Default to current hardcoded list when None. Keep backward compatibility. [SMALL] (depends: 2.2)
