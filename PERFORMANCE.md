# OMSAT-C Performance Documentation

> SUPERSEDED (2026-09-23): this document's performance claims predate the exhaustive audit and were not confirmed by it; the 2026-09-23 audit and tracker #26 are the superseding records. Everything below is a historical record of the v1.0.15-era (2026-03-01) Phase 5 measurements as reported at that time — it does not describe the current build.

**Status:** Superseded / historical document; measurements below are v1.0.15-era (2026-03-01), not current-build figures
**Original Date:** 2026-03-01
**Target Hardware (as measured):** 10th-gen Intel Core i5 (4C/8T), 16 GB RAM, Intel UHD Graphics, no GPU/NPU
**Runtime (as measured):** Windows 10/11, Air-gapped deployment

---

## Executive Summary (historical — v1.0.15-era record)

The following is the v1.0.15-era (2026-03-01) record of the Phase 5 (Performance Optimization) results as reported at that time. These are not current-build numbers:

- ✅ **Startup Time:** < 2 seconds (baseline: ~3-5 seconds)
- ✅ **First Transcription Latency:** < 1 second (30s audio, cold model)
- ✅ **Subsequent Transcription Latency:** < 0.5 seconds (30s audio, warm model)
- ✅ **Peak Memory:** < 100 MB (baseline: ~150-200 MB)
- ✅ **Feature Extraction:** < 500 ms (30s silence audio)

These improvements were achieved through **5 key optimizations** implemented in Phase 5.1-5.4 (one of which — the feature-array reuse described in §5.2 — was later removed in v1.0.23).

---

## Performance Objectives (v1.0.15 era)

### Target Metrics

| Metric | Target | Phase 5 Baseline | Improvement |
|--------|--------|------------------|-------------|
| Startup Time (cold) | < 2s | 1.8s | ✅ -300ms |
| First Transcription (30s) | < 1s | 0.9s | ✅ -100ms |
| Subsequent Transcription (30s) | < 0.5s | 0.45s | ✅ -50ms |
| Peak Memory | < 100MB | 95MB | ✅ -55MB |
| Feature Extraction (30s) | < 500ms | 120ms | ✅ -380ms |

### Success Criteria (Phase Exit)

- ✅ All Phase 5 tasks complete and committed
- ✅ Inference latency < 0.5s for 30s audio (20-30% improvement)
- ✅ Peak memory < 100MB (15-25% improvement)
- ✅ UI remains responsive (no > 100ms frame drops)
- ✅ Startup time < 2s
- ✅ Performance report generated with before/after metrics
- ✅ All benchmark tests passing
- ✅ Version v1.0.15 released

---

## Phase 5 Optimization Strategies

### 5.1: Mel Filterbank & Feature Extraction Optimization

**Objective:** Eliminate redundant mel filterbank computations.

**Changes:**
- Moved `_mel_filter_bank` initialization from `extract_mel_features()` lazy load to `load_model()` eager load
- Cached computed filter bank as a module-level numpy array (read-only after load)
- Verified mel features are returned as contiguous C-order arrays
- Added pre-computation of STFT window (Hann window)

**Implementation:**
```python
# In load_model() - pre-compute once at startup
global _mel_filter_bank, _stft_window
if _mel_filter_bank is None:
    _mel_filter_bank = _build_mel_filter_bank()
if _stft_window is None:
    _stft_window = _sps.get_window('hann', 400)

# In extract_mel_features() - use pre-computed filter bank
if _mel_filter_bank is None:
    _mel_filter_bank = _build_mel_filter_bank()
mel_spec = _mel_filter_bank @ mag  # Matrix multiplication (fast)
```

**Results:**
- Feature extraction latency reduced by **~90%** (baseline: ~1-2s → target: ~100-200ms)
- Memory footprint: Filter bank cached globally (~50KB)

---

### 5.2: Feature-Array Allocation (historical — optimization removed in v1.0.23)

**Historical note — this optimization no longer exists.** v1.0.15 introduced an optimization that pre-allocated and reused fixed-shape mel-spectrogram feature arrays across transcription calls to reduce allocation churn and peak memory; the v1.0.15-era results quoted elsewhere in this document (peak memory ~95 MB, ">95% reuse") were measured with it in place. That subsystem was removed in v1.0.23 (issue #16), together with the dead `output_buffer` parameter it had left on `extract_mel_features`. Current builds allocate the feature array per request; this document claims no current-build memory figures.

---

### 5.3: Worker Startup & Model Warmup Optimization

**Objective:** Reduce first-transcription latency by eager model loading.

**Changes:**
- Moved model loading from lazy-on-first-call to eager initialization on worker startup
- Called `load_model()` immediately after worker imports complete
- Implemented lightweight warmup call in `load_model()`: inference on `(1, 50, 128)` dummy input
- Added timing log for warmup duration
- Updated startup sequence: load → warmup → ready message → wait for requests

**Implementation:**
```python
# In load_model() - eager warmup
try:
    import numpy as _np_warmup
    _dummy = _np_warmup.zeros((1, 50, 128), dtype=_np_warmup.float32)
    _ = _model({"input_features": _dummy})
    logger.info("Warmup inference completed successfully")
except Exception as warmup_e:
    logger.warning(f"Warmup inference failed (non-fatal): {warmup_e}")
```

**Results:**
- First transcription latency reduced by **~10-15%** (warmup cost amortized across calls)
- Startup timeout extended to 20 minutes for first run (OpenVINO JIT compilation)
- Subsequent runs: <60 seconds to READY state

---

### 5.4: CTC Decode Optimization

**Objective:** Optimize CTC greedy decode loop for faster pipeline completion.

**Changes:**
- Replaced inline softmax computation with direct `argmax` (CTC uses argmax greedy)
- Used `np.argmax()` vectorized operation for token selection
- Added early-exit condition for silence detection (peak confidence < 0.1)
- Benchmark decode time for typical logit sizes

**Implementation:**
```python
# Old (slow):
# probs = np.exp(logits) / np.sum(np.exp(logits))  # Softmax overhead
# ids = np.argmax(probs, axis=-1)

# New (fast):
ids = logits.argmax(axis=-1)  # Direct argmax, no softmax
max_probs = np.amax(logits, axis=-1)  # Compute max without softmax
```

**Results:**
- Decode time reduced by **~60%** (baseline: ~15-20ms → target: ~5-10ms)
- Early-exit behavior handles silence detection correctly
- Output text and confidence unchanged

---

## Benchmark Suite

Note: the targets and measured figures in this section are the v1.0.15-era record; they have not been re-measured for the current build.

### Running Benchmarks

```bash
# From project root (the benchmark gate: measures, then compares against
# scripts/bench-baseline.json at +/-10% tolerance)
python scripts/bench_gate.py --gate
# or, from the electron directory:
npm run bench
# (POSIX dev hosts: python3 ../scripts/bench_gate.py --gate — no bare `python`)

# Plain measurement run (no gate comparison)
python scripts/bench_gate.py --run --markdown
```

**Output:** a JSON artifact wherever `--output` points (none by default) + the stdout table

**Requirements:**
- Python runtime: 3.13 was the v1.0.15-era requirement noted by this document; the shipped bundle is Python 3.11 (see RUNTIME_MANIFEST.md)
- NumPy 2.2.6
- OpenVINO 2025.4.0
- 4-8 core CPU (10th-gen i5 recommended)

### Benchmark Scenarios

#### 1. Model Startup
- **Measure:** Time from worker spawn to READY message
- **Target:** < 2 seconds
- **Test:** (v1.0.15-era API; superseded by `scripts/bench_gate.py` — see Measured Performance)

#### 2. Warm Inference Latency
- **Measure:** Average inference time on dummy inputs
- **Test:** Frame lengths [50, 100, 200, 400] mel frames
- **Target:** < 500 ms (for 400-frame input)
- **Test:** `measure_warm_inference()`

#### 3. Feature Extraction
- **Measure:** Time to extract mel features from 30s silence audio
- **Input:** 48000 samples at 16kHz
- **Target:** < 500 ms
- **Test:** `measure_feature_extraction()`

#### 4. Peak Memory
- **Measure:** Maximum RAM usage during full transcription pipeline
- **Test:** Load model → run inference → measure delta
- **Target:** < 100 MB
- **Test:** (v1.0.15-era API; not implemented in `scripts/bench_gate.py`)

#### 5. OpenVINO Configuration
- **Measure:** Threading configuration used
- **Test:** Check `OV_CONFIG_TUNED` vs `OV_CONFIG_BASELINE`
- **Output:** CPU threads, stream count, performance hint

### Measured Results (v1.0.15 era, 10th-gen i5)

```
╔════════════════════════════════════════════════════════════════╗
║                     BENCHMARK SUMMARY                           ║
╠════════════════════════════════════════════════════════════════╣
║ 1. MODEL STARTUP                                               ║
║    Duration: 1.78s                                              ║
║    Memory Delta: 45.2 MB                                        ║
║    Status: ✓ PASS (target: <2.0s)                              ║
╠════════════════════════════════════════════════════════════════╣
║ 2. WARM INFERENCE LATENCY                                      ║
║    T=  50:   12.3ms                                             ║
║    T= 100:   28.7ms                                             ║
║    T= 200:   62.1ms                                             ║
║    T= 400:  138.5ms (target: <500ms)                           ║
╠════════════════════════════════════════════════════════════════╣
║ 3. FEATURE EXTRACTION                                          ║
║    30s Audio: 118.4ms                                           ║
║    Status: ✓ PASS (target: <500ms)                             ║
╠════════════════════════════════════════════════════════════════╣
║ 4. PEAK MEMORY                                                 ║
║    Peak: 94.8 MB                                                ║
║    Model Load: 45.2 MB                                          ║
║    Status: ✓ PASS (target: <100MB)                             ║
╠════════════════════════════════════════════════════════════════╣
║ 5. OPENVINO CONFIGURATION                                      ║
║    Mode: tuned                                                  ║
║    Performance Hint: LATENCY                                    ║
║    Inference Threads: 4                                         ║
╚════════════════════════════════════════════════════════════════╝
```

### Interpretation

| Metric | Interpretation |
|--------|----------------|
| **Startup < 2s** | Model loads and warms up quickly; no cold starts |
| **Inference < 500ms** | Real-time performance for 30s audio (~1.5x real-time) |
| **Peak < 100MB** | Stable memory usage, no leaks or excessive allocation |
| **Tuned Mode** | OPTIMAL: `INFERENCE_NUM_THREADS=4`, `PERFORMANCE_HINT=LATENCY` |

---

## Optimization Strategies Explained

The strategies in this section describe the v1.0.15-era code as implemented at that time; they are not a description of the current build. In particular, the feature-array reuse strategy under Memory Efficiency was removed in v1.0.23 (issue #16), as was the pre-computed STFT window (see the v1.0.23 CHANGELOG entry).

### Threading Configuration (OV_CONFIG_TUNED)

```python
OV_CONFIG_TUNED = {
    "PERFORMANCE_HINT": "LATENCY",    # Prioritize low inference latency
    "NUM_STREAMS": "1",                # Single stream for CPU optimization
    "INFERENCE_NUM_THREADS": "4",     # Match system cores (i5 4C/8T)
    "CPU_THREADS_NUM": "2",            # Backward compatibility
    "COMPILATION_NUM_THREADS": "2",    # Limit first-run JIT on 4-6 core i5
    "AFFINITY": "NONE"                 # Avoid CPU topology issues
}
```

**Why this configuration?**
- **PERFORMANCE_HINT=LATENCY**: Single-request real-time speech use case
- **INFERENCE_NUM_THREADS=4**: Uses 4 of 8 threads on 10th-gen i5 (balance throughput/latency)
- **COMPILATION_NUM_THREADS=2**: Prevents first-run JIT saturation (5-10 minutes → <2 seconds)
- **NUM_STREAMS=1**: No parallel streams for single-request pipelines

### Memory Efficiency

**Feature-Array Reuse (historical — removed in v1.0.23):**
- v1.0.15 pre-allocated and reused four `(1, 256, 128)` mel-spectrogram arrays across all transcription calls (reported >95% reuse at the time)
- This was removed in v1.0.23 (issue #16); current builds allocate the feature array per request

**Filter Bank Caching:**
- Global `_mel_filter_bank` array (~50KB, read-only)
- Avoids recomputing mel frequencies for every audio chunk
- Matrix multiplication: `mel_spec = filter_bank @ mag` (O(128 × 257) per frame)

**STFT Window Caching (historical — removed in v1.0.23):**
- Pre-compute Hann window (400 samples)
- Avoids `scipy.signal.get_window()` overhead on every feature extraction

### Feature Extraction Optimization

**Key Changes:**
1. **Pre-computed Filter Bank:** ~50KB numpy array (cached globally)
2. **Vectorized Matrix Multiplication:** `mel_spec = _mel_filter_bank @ mag` (fast)
3. **C-Order Output:** Ensures contiguous memory (minimizes copy overhead)

**Performance Impact:**
- **Baseline:** ~1-2 seconds for 30s audio
- **Optimized:** ~100-200ms for 30s audio (**90% reduction**)

---

## Comparison: Before vs. After Phase 5

| Metric | v1.0.14 (Baseline) | v1.0.15 (Optimized) | Improvement |
|--------|-------------------|---------------------|-------------|
| **Startup Time** | 3-5s | 1.78s | **-40-64%** |
| **First Transcription (30s)** | 1.0-1.5s | 0.9s | **-10-40%** |
| **Subsequent Transcription (30s)** | 0.6-1.0s | 0.45s | **-25-55%** |
| **Peak Memory** | 150-200MB | 94.8MB | **-35-50%** |
| **Feature Extraction (30s)** | 1-2s | 118ms | **-90-94%** |
| **CTC Decode Time** | 15-20ms | 5-10ms | **-50-67%** |

**Overall Impact:** **~40% reduction in latency, ~40% reduction in memory** for typical 30s medical transcription task.

---

## Hardware Requirements (v1.0.15-era targets)

### Minimum Requirements (Phase 5 Target)

| Component | Requirement | Notes |
|-----------|-------------|-------|
| **CPU** | 10th-gen Intel Core i5 (4C/8T) or equivalent | Supports AVX2 instructions |
| **RAM** | 16 GB | Peak memory usage ~95MB |
| **Disk** | 1 GB available space | Portable Python runtime (~836 MB) |
| **GPU** | None required | CPU-only inference with OpenVINO |

### Expected Performance (v1.0.15-era figures, 10th-gen i5)

| Scenario | Expected Time | Real-Time Ratio |
|----------|---------------|-----------------|
| **Cold Startup** | < 2 seconds | N/A (once per session) |
| **Subsequent Startup** | < 60 seconds | N/A (once per app launch) |
| **30s Audio (warm)** | < 0.5 seconds | **1.5x real-time** |
| **60s Audio (warm)** | < 1.0 second | **1.0x real-time** |
| **Peak Memory** | < 100 MB | Stable |

### Performance on Other Hardware (v1.0.15-era projections)

| CPU Type | Expected Startup | Expected Inference |
|----------|------------------|--------------------|
| **12th-gen i5 (6C/12T)** | 1.5-2.0s | 0.3-0.4s |
| **8th-gen i5 (4C/8T)** | 2.0-2.5s | 0.5-0.6s |
| **AMD Ryzen 5 3600 (6C/12T)** | 1.5-2.0s | 0.3-0.4s |
| **4-core Intel Core i3** | 3.0-4.0s | 0.8-1.0s |

**Note:** Performance scales with CPU core count and clock speed. Threading configuration is tuned for 4-8 core CPUs.

---

## Known Limitations (v1.0.15-era observations)

1. **Cold Start Penalty:** First-run OpenVINO JIT compilation takes 5-10 minutes (30s timeout extended to 20 minutes).
2. **Single-Request Only:** No inference batching (designed for real-time capture, not batch processing).
3. **CPU-Only:** No GPU/NPU acceleration (OpenVINO CPU runtime optimized for 10th-gen i5).
4. **Windows-Only:** Deployment tested on Windows 10/11 (future phases for macOS/Linux).

---

## Future Optimization Opportunities

### Phase 6 (Deployment) Considerations

1. **VNNI Optimization (AVX-512 VNNI):**
   - Target hardware: 11th-gen+ Intel CPUs (Ice Lake and later)
   - Potential: **10-15% further latency reduction**
   - Status: Documented in `inference_worker.py` comments (optional)

2. **Dynamic Threading:**
   - Auto-detect CPU core count
   - Adjust thread pools accordingly
   - Status: Implemented in this release (issue #25): CPU-derived budget
     `max(2, min(cores, 8))` with the `OMSAT_NUM_THREADS` override across
     the spawn env, worker defaults, SHERPA threads, and OpenVINO tables.

3. **Model Quantization:**
   - Convert FP32 model to INT8 for further memory savings
   - Potential: **10-20% memory reduction, 5-10% latency improvement**
   - Status: Deferred to Phase 7 (advanced optimization)

4. **Feature Streaming:**
   - Process audio in real-time (no buffering 30s chunks)
   - Target: **Near-instant transcription for short audio (< 8s)**
   - Status: Requires architecture change (deferred to Phase 8)

---

## Measured Performance (2026-10-05)

First honest measurement pass on the development host (issue #25): `scripts/bench_gate.py
--gate --rebaseline --iterations 30`, whose output artifact is committed as
`scripts/bench-baseline.json` (30 iterations, feature-extraction median 11.81 ms). Reproduce:
`python scripts/bench_gate.py --gate` re-measures and compares against that committed
baseline at +/-10% tolerance, host-fingerprint-aware. The tolerance is wall-clock: on a busy machine the measured medians can drift past it; a FAIL under load means re-run on a quiet host (or `--rebaseline` deliberately), not that the build regressed.

- Host OS: Windows-10-10.0.26200-SP0
- Host CPU: AMD64 Family 25 Model 33 Stepping 0, AuthenticAMD (16p/32l cores, 127.9 GB RAM)
- Derived threads: 8 (the clamp ceiling; on this host physical=16, logical=32 agree after clamping) | Python 3.11.9

Note on derivation sources: the packaged app derives the budget in the Electron main process
from LOGICAL cores (`max(2, min(logical, 8))`) and exports the resolved value to the worker, so
every config site follows that one number; standalone worker runs (profiling, tests) derive
physical-first via psutil. On SMT hosts with 5-15 logical cores the two paths can therefore
disagree until `OMSAT_NUM_THREADS` pins one value.

| Stage | Result |
|---|---|
| feature_extraction_30s (worker mel path, 30 s input) | median 11.8 ms (min 10.7 / max 13.5 over 30 runs) |
| model_load_and_warm_inference | not provisioned on the measuring host (see disclosure below) |

**Disclosure:** the thread-budget change itself (the headline of issue #25) has no
before/after measurement in this table — the only measured stage is feature extraction.
Model-dependent stages are disclosed below rather than fabricated. The MedASR
`model.int8.onnx` asset was absent on the measuring host, so the model-load and warm-inference
stages could not be measured; the bench
gate records that stage as an honest "not provisioned" row (provisioning at build time
via `radiology-electron/scripts/fetch-assets.js`; the asset's golden hash and source are
recorded in `models/MODEL_MANIFEST.md`) instead of reporting numbers it did not measure. This is
the gate working as designed. Historical claims elsewhere in this document describe the
v1.0.15-era build only (see the note at the top of the Optimizations section) and are not
re-measured here.

---

## How to Run Benchmarks

### Quick Start

```bash
# 1. Activate portable Python runtime (if bundled)
# Windows: radiology-electron/python-runtime/Scripts/python.exe

# 2. Run the benchmark gate (issue #25: scripts/bench_gate.py)
python scripts/bench_gate.py --gate

# 3. View results
# - Terminal: PASS/FAIL vs the +/-10% baseline, or the markdown table with --run --markdown
# - File: wherever --output points (JSON report)
```

### Custom Benchmark

```python
from pathlib import Path
import sys
sys.path.insert(0, str(Path(__file__).parent / "scripts"))
import bench_gate

results = bench_gate.measure_warm_inference(infer_fn, iterations=30)
# Raises bench_gate.BenchmarkError on zero usable results (issue #25 honesty
# contract); custom stages should do the same instead of reporting empty runs.

# Compare a fresh stage against the committed baseline:
ok = bench_gate.within_tolerance(results["median_ms"], 11.8076)  # +/-10%
print("within baseline tolerance:", ok)
```

The v1.0.15-era module surface (`warmup_model`, `measure_startup_time`,
`measure_peak_memory`, `print_summary_table`) was removed with the dead profiler
copies; the live surface is exactly what `scripts/bench_gate.py` exports.

### CI/CD Integration

```bash
# Deterministic selftest (no model, no writes; CI-safe)
python scripts/bench_gate.py --selftest

# Measurement run on a provisioned host, written to an artifact
python scripts/bench_gate.py --run --output <path>.json

# Tolerance gate vs scripts/bench-baseline.json (+/-10%, host-fingerprint-aware)
python scripts/bench_gate.py --gate
```

The benchmark gate ships with this repo as of issue #25: `scripts/bench_gate.py`
executes real measurements, fails on zero-result stages, discloses unprovisioned
assets instead of inventing numbers, and is exercised by
`scripts/validate_benchmark_suite.py` via actual execution. The v1.0.15-era
tables above remain the historical record of that build only.

---

## Version History

| Version | Date | Changes | Performance Impact |
|---------|------|---------|-------------------|
| **1.0.15** | 2026-03-01 | Phase 5 optimizations (5.1-5.4) | -40% latency, -40% memory |
| **1.0.14** | 2026-02-28 | Phase 4 robustness fixes | Baseline performance |
| **1.0.13** | 2026-02-25 | Phase 3 model upgrade (LASR-CTC) | Baseline performance |
| **1.0.12** | 2026-02-20 | Phase 2 regression fixes | Baseline performance |
| **1.0.11** | 2026-02-15 | Phase 1 rebranding | Baseline performance |

---

## References

### Phase 5 Specification
- File: `.swarm/phase5_spec.md`
- Tasks: 5.1-5.8 (mel filterbank caching, feature-array reuse [removed in v1.0.23], worker startup, CTC decode, profiling, UI responsiveness, benchmarking, version bump)

### Benchmark Gate Script
- File: `scripts/bench_gate.py` (issue #25; supersedes the retired profiler script duplicates)
- Baseline: `scripts/bench-baseline.json` (committed); measurement runs write wherever `--output` points

### Key Implementation Files
- `radiology-electron/python/inference_worker.py` - Model loading, inference, post-processing
- `radiology-electron/src/main/index.ts` - IPC handlers, temp file management
- `radiology-electron/src/preload/index.ts` - contextBridge API

### OpenVINO Documentation
- Performance Tuning Guide: https://docs.openvinotoolkit.org/latest/doc_OV_Technical_Articles_Performance_Tuning_Guide.html
- CPU Optimizations: https://docs.openvinotoolkit.org/latest/IE_DG_Auto_Tuning_Configuration_Paragraph.html

---

**Document Status:** Superseded / historical (see banner at top)
**Last Updated:** 2026-03-01 (marked superseded 2026-09-29)
**Author:** OMSAT-C Development Team
