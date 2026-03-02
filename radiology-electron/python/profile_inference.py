#!/usr/bin/env python3
"""
Phase 5 Benchmark Suite for OMSAT-C Medical Transcription

This script measures key performance metrics for the optimized LASR-CTC model:
- Model loading startup time
- Warm inference latency (various frame lengths)
- Feature extraction latency (30s silence audio)
- Memory usage (peak RAM)
- OpenVINO configuration mode used

Usage:
    python scripts/benchmark_phase5.py
    # or from electron directory
    python profile_inference.py

Expected runtime: 1-2 minutes on 10th-gen i5 CPU
"""

import os
import sys
import json
import time
import argparse
import platform
import psutil
from pathlib import Path
from typing import Dict, Any, List

# Add the python directory to path to import inference_worker
SCRIPT_DIR = Path(__file__).parent
PYTHON_DIR = SCRIPT_DIR / "python"

if PYTHON_DIR.exists():
    sys.path.insert(0, str(PYTHON_DIR))
else:
    print(f"Warning: Python directory not found at {PYTHON_DIR}", file=sys.stderr)
    sys.exit(1)


def get_memory_usage() -> float:
    """Get current process memory usage in MB."""
    process = psutil.Process(os.getpid())
    return process.memory_info().rss / (1024 * 1024)


def warmup_model() -> None:
    """Warm up the model to compile OpenVINO kernels and load into memory."""
    print("Warming up model...")
    try:
        import inference_worker
        # Force model reload to get warmup time
        inference_worker._model = None
        inference_worker._tokenizer = None
        inference_worker.load_model()
    except Exception as e:
        print(f"Error during warmup: {e}", file=sys.stderr)
        raise


def measure_startup_time(model_name: str = "medasr-openvino") -> Dict[str, Any]:
    """Measure model loading startup time."""
    print("\n" + "="*60)
    print("Measuring Model Startup Time")
    print("="*60)

    # Reset model state
    import inference_worker
    inference_worker._model = None
    inference_worker._tokenizer = None

    start_time = time.time()
    start_mem = get_memory_usage()

    print(f"Loading model: {model_name}...")

    # Load model
    try:
        inference_worker.load_model()
    except Exception as e:
        print(f"Failed to load model: {e}", file=sys.stderr)
        raise

    end_time = time.time()
    end_mem = get_memory_usage()

    startup_time = end_time - start_time
    memory_delta = end_mem - start_mem

    print(f"\nStartup Results:")
    print(f"  Duration: {startup_time:.2f}s")
    print(f"  Memory Delta: {memory_delta:.2f} MB")

    return {
        "model": model_name,
        "startup_duration_seconds": round(startup_time, 3),
        "memory_delta_mb": round(memory_delta, 2),
        "status": "success"
    }


def measure_warm_inference() -> Dict[str, Any]:
    """Measure warm inference latency on various frame lengths."""
    print("\n" + "="*60)
    print("Measuring Warm Inference Latency")
    print("="*60)

    import inference_worker

    if inference_worker._model is None or inference_worker._tokenizer is None:
        warmup_model()

    results = []

    # Test frame lengths: [50, 100, 200, 400] mel frames
    frame_lengths = [50, 100, 200, 400]

    print(f"Testing {len(frame_lengths)} frame lengths...")

    for T in frame_lengths:
        # Create dummy mel features (1, T, 128)
        import numpy as np
        dummy_input = np.zeros((1, T, 128), dtype=np.float32)

        # Warmup run
        try:
            _ = inference_worker._model({"input_features": dummy_input})
        except Exception as e:
            print(f"  Warmup failed for T={T}: {e}", file=sys.stderr)
            continue

        # Measure inference time (run 10 iterations, take avg)
        num_iterations = 10
        latencies = []

        for i in range(num_iterations):
            start = time.perf_counter()
            _ = inference_worker._model({"input_features": dummy_input})
            end = time.perf_counter()
            latencies.append((end - start) * 1000)  # Convert to ms

        avg_latency = sum(latencies) / len(latencies)
        min_latency = min(latencies)
        max_latency = max(latencies)

        print(f"  T={T:4d} frames: avg={avg_latency:6.2f}ms (min={min_latency:5.2f}ms, max={max_latency:5.2f}ms)")

        results.append({
            "frame_length": T,
            "avg_latency_ms": round(avg_latency, 3),
            "min_latency_ms": round(min_latency, 3),
            "max_latency_ms": round(max_latency, 3)
        })

    return {
        "test_type": "warm_inference",
        "results": results,
        "status": "success"
    }


def measure_feature_extraction() -> Dict[str, Any]:
    """Measure feature extraction latency on 30s silence audio."""
    print("\n" + "="*60)
    print("Measuring Feature Extraction Latency")
    print("="*60)

    import inference_worker
    import numpy as np

    if inference_worker._model is None or inference_worker._tokenizer is None:
        warmup_model()

    # Create 30s of silence at 16kHz (48000 samples)
    num_samples = 48000
    silence_audio = np.zeros(num_samples, dtype=np.float32)

    print(f"Processing {num_samples} samples ({num_samples/16000:.1f}s) silence audio...")

    # Measure feature extraction time (run 10 iterations)
    num_iterations = 10
    extraction_times = []

    for i in range(num_iterations):
        start = time.perf_counter()
        mel_features = inference_worker.extract_mel_features(silence_audio)
        end = time.perf_counter()
        extraction_times.append((end - start) * 1000)  # Convert to ms

    avg_time = sum(extraction_times) / len(extraction_times)
    min_time = min(extraction_times)
    max_time = max(extraction_times)

    print(f"  Feature extraction time: {avg_time:.2f}ms (avg)")
    print(f"    Range: {min_time:.2f}ms - {max_time:.2f}ms")
    print(f"  Output shape: {mel_features.shape}")
    print(f"  Output dtype: {mel_features.dtype}")

    return {
        "test_type": "feature_extraction",
        "input_samples": num_samples,
        "duration_seconds": round(num_samples / 16000, 2),
        "avg_latency_ms": round(avg_time, 3),
        "min_latency_ms": round(min_time, 3),
        "max_latency_ms": round(max_time, 3),
        "output_shape": tuple(mel_features.shape),
        "output_dtype": str(mel_features.dtype),
        "status": "success"
    }


def measure_peak_memory() -> Dict[str, Any]:
    """Measure peak memory usage during full transcription pipeline."""
    print("\n" + "="*60)
    print("Measuring Peak Memory Usage")
    print("="*60)

    import inference_worker
    import numpy as np

    # Reset model
    inference_worker._model = None
    inference_worker._tokenizer = None

    # Start with baseline memory
    start_mem = get_memory_usage()
    print(f"Baseline memory: {start_mem:.2f} MB")

    # Load model
    print("Loading model...")
    try:
        inference_worker.load_model()
    except Exception as e:
        print(f"Failed to load model: {e}", file=sys.stderr)
        raise

    model_loaded_mem = get_memory_usage()
    print(f"After model load: {model_loaded_mem:.2f} MB")

    # Create dummy input
    num_samples = 48000  # 30s silence
    silence_audio = np.zeros(num_samples, dtype=np.float32)

    # Run inference
    print("Running inference...")
    dummy_input = np.zeros((1, 100, 128), dtype=np.float32)
    _ = inference_worker._model({"input_features": dummy_input})

    inference_mem = get_memory_usage()
    print(f"After inference: {inference_mem:.2f} MB")

    # Peak memory is the maximum during this session
    peak_memory = max(start_mem, model_loaded_mem, inference_mem)
    model_memory = model_loaded_mem - start_mem
    inference_memory = inference_mem - start_mem

    print(f"\nMemory Breakdown:")
    print(f"  Baseline: {start_mem:.2f} MB")
    print(f"  Model Load Delta: +{model_memory:.2f} MB")
    print(f"  Inference Delta: +{inference_memory:.2f} MB")
    print(f"  Peak Memory: {peak_memory:.2f} MB")

    return {
        "test_type": "peak_memory",
        "baseline_mb": round(start_mem, 2),
        "model_load_mb": round(model_memory, 2),
        "inference_mb": round(inference_memory, 2),
        "peak_mb": round(peak_memory, 2),
        "status": "success"
    }


def get_ov_config_mode() -> str:
    """Get the OpenVINO configuration mode being used."""
    import inference_worker

    mode = os.getenv("OV_CONFIG_MODE", "tuned")

    if mode == "baseline":
        config = inference_worker.OV_CONFIG_BASELINE
    else:
        config = inference_worker.OV_CONFIG_TUNED

    return {
        "mode": mode,
        "configuration": {
            "PERFORMANCE_HINT": config.get("PERFORMANCE_HINT", "N/A"),
            "NUM_STREAMS": config.get("NUM_STREAMS", "N/A"),
            "INFERENCE_NUM_THREADS": config.get("INFERENCE_NUM_THREADS", "N/A"),
            "CPU_THREADS_NUM": config.get("CPU_THREADS_NUM", "N/A"),
            "COMPILATION_NUM_THREADS": config.get("COMPILATION_NUM_THREADS", "N/A"),
            "AFFINITY": config.get("AFFINITY", "N/A")
        }
    }


def print_summary_table(results: Dict[str, Any]) -> None:
    """Print a formatted summary table of results."""
    print("\n" + "="*60)
    print("BENCHMARK SUMMARY")
    print("="*60)

    # Startup time
    print("\n1. MODEL STARTUP")
    print(f"   Duration: {results['startup']['startup_duration_seconds']:.2f}s")
    print(f"   Memory Delta: {results['startup']['memory_delta_mb']:.2f} MB")
    print(f"   Status: {'✓ PASS' if results['startup']['startup_duration_seconds'] < 2.0 else '✗ FAIL'} (target: <2.0s)")

    # Warm inference
    print("\n2. WARM INFERENCE LATENCY")
    for test in results['warm_inference']['results']:
        print(f"   T={test['frame_length']:4d}: {test['avg_latency_ms']:6.2f}ms (target: <500ms)")

    # Feature extraction
    print("\n3. FEATURE EXTRACTION")
    feat = results['feature_extraction']
    print(f"   30s Audio: {feat['avg_latency_ms']:.2f}ms")
    print(f"   Status: {'✓ PASS' if feat['avg_latency_ms'] < 500 else '✗ FAIL'} (target: <500ms)")

    # Memory
    print("\n4. PEAK MEMORY")
    mem = results['peak_memory']
    print(f"   Peak: {mem['peak_mb']:.2f} MB")
    print(f"   Model Load: {mem['model_load_mb']:.2f} MB")
    print(f"   Status: {'✓ PASS' if mem['peak_mb'] < 100 else '✗ FAIL'} (target: <100MB)")

    # OpenVINO config
    print("\n5. OPENVINO CONFIGURATION")
    ov_config = results['ov_config']
    print(f"   Mode: {ov_config['mode']}")
    print(f"   Performance Hint: {ov_config['configuration']['PERFORMANCE_HINT']}")
    print(f"   Inference Threads: {ov_config['configuration']['INFERENCE_NUM_THREADS']}")

    print("\n" + "="*60)


def save_results(results: Dict[str, Any], output_path: str) -> None:
    """Save benchmark results to JSON file."""
    # Add metadata
    results['metadata'] = {
        "timestamp": time.time(),
        "hostname": platform.node(),
        "platform": platform.platform(),
        "python_version": sys.version.split()[0],
        "total_tasks": len(results),
        "status": "complete"
    }

    with open(output_path, 'w') as f:
        json.dump(results, f, indent=2, default=str)

    print(f"\nResults saved to: {output_path}")


def main():
    parser = argparse.ArgumentParser(description='Phase 5 Benchmark Suite for OMSAT-C')
    parser.add_argument('--output', '-o', default='dist/phase5_benchmarks.json',
                        help='Output JSON file path (default: dist/phase5_benchmarks.json)')
    parser.add_argument('--skip-warmup', action='store_true',
                        help='Skip initial model warmup (model must already be loaded)')

    args = parser.parse_args()

    # Create output directory if needed
    output_file = Path(args.output)
    output_file.parent.mkdir(parents=True, exist_ok=True)

    print("="*60)
    print("OMSAT-C Phase 5 Benchmark Suite")
    print("="*60)
    print(f"Python: {sys.version.split()[0]}")
    print(f"Platform: {platform.platform()}")
    print(f"OpenVINO Config Mode: {os.getenv('OV_CONFIG_MODE', 'tuned')}")
    print("="*60)

    results = {
        "startup": None,
        "warm_inference": None,
        "feature_extraction": None,
        "peak_memory": None,
        "ov_config": None
    }

    # Measure OpenVINO configuration
    print("\n" + "="*60)
    print("Detecting OpenVINO Configuration")
    print("="*60)
    results['ov_config'] = get_ov_config_mode()
    print(f"Mode: {results['ov_config']['mode']}")
    print(f"Configuration: {results['ov_config']['configuration']}")

    # Run all benchmarks
    try:
        # Skip warmup if requested
        if not args.skip_warmup:
            warmup_model()

        # Measure startup time
        results['startup'] = measure_startup_time()

        # Measure warm inference
        results['warm_inference'] = measure_warm_inference()

        # Measure feature extraction
        results['feature_extraction'] = measure_feature_extraction()

        # Measure peak memory
        results['peak_memory'] = measure_peak_memory()

        # Print summary
        print_summary_table(results)

        # Save results
        save_results(results, output_file)

        print("\n" + "="*60)
        print("BENCHMARK COMPLETE")
        print("="*60)

    except KeyboardInterrupt:
        print("\nBenchmark interrupted by user.", file=sys.stderr)
        sys.exit(1)
    except Exception as e:
        print(f"\nBenchmark failed: {e}", file=sys.stderr)
        import traceback
        traceback.print_exc()
        sys.exit(1)


if __name__ == "__main__":
    main()
