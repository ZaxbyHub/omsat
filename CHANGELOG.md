# Changelog

All notable changes to this project will be documented in this file.

## [1.0.22] - 2026-03-16

### Fixed
- Double-overlap bug in transcription pipeline (audio tail no longer prepended twice on OpenVINO backend)
- Buffer pool tracking now uses explicit marker attribute instead of unstable id()
- batch_compiled KeyError fixed for uppercase vocabulary terms
- Removed dead code from apply_user_vocab function
- sherpa thread utilization optimized for 11th-gen i5 (uses min(4, cpu_count))

### Changed
- stitch_transcripts redundant_phrases is now configurable via optional parameter

---

## [1.0.15] - 2026-03-01

### Phase 5: Version bump

### Added
- Version increment to 1.0.15

---

## [1.0.14] - [Date]

### Added
- [Previous version features]

### Changed
- [Previous version changes]

### Fixed
- [Previous version bug fixes]
