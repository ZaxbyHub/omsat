/**
 * Single source of truth for the cross-process protocol limits shared by the
 * Electron main process and the Python inference worker (issue #37 F-020).
 *
 * `MAX_AUDIO_FRAME_BYTES` is the hard cap on one binary audio frame the main
 * process accepts from the renderer and forwards to the worker over stdin.
 * The Python worker mirrors this value as `_MAX_AUDIO_FRAME_BYTES`
 * (python/inference_worker.py) — Workstream K PR 2 (#39) owns the Python-side
 * import; do NOT change this value here without coordinating K-2: the two
 * sides must agree on the cap or a frame accepted here is rejected there (and
 * vice versa), surfacing as a spurious transcription failure.
 */

export const MAX_AUDIO_FRAME_BYTES = 100 * 1024 * 1024;
