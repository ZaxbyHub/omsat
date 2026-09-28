#!/usr/bin/env python3
"""
Test replay script for CPU-only load testing.
This script takes a prerecorded PCM file and replays it to the inference worker
at configurable pace while measuring latency and memory usage.
"""

import argparse
import time
import numpy as np
import psutil
import os
import sys
from pathlib import Path

# Add the python/ directory to the Python path so we can import the worker
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))

# Dev-only load tool (moved from python/test_replay.py, issue #21): importing
# this file must never happen under pytest - it is not a test module. Import
# errors propagate loudly instead of exiting quietly at import time.
import inference_worker as worker  # noqa: E402

def parse_args():
    parser = argparse.ArgumentParser(description="Test replay script for CPU-only load testing")
    parser.add_argument("pcm_file", help="Path to prerecorded PCM file (16kHz mono)")
    parser.add_argument("--pace", type=float, default=1.0, help="Playback pace (1.0 = real-time, 2.0 = 2x speed)")
    parser.add_argument("--chunk-size", type=int, default=16000, help="Audio chunk size in samples (default: 16000 for 1s at 16kHz)")
    parser.add_argument("--verbose", action="store_true", help="Print detailed timing information")
    return parser.parse_args()

def load_pcm_file(file_path, chunk_size=16000):
    """Load PCM file and return chunks"""
    try:
        # Load the PCM file as int16 array
        data = np.fromfile(file_path, dtype=np.int16)
        # Reshape to chunks of specified size
        chunks = []
        for i in range(0, len(data), chunk_size):
            chunk = data[i:i+chunk_size]
            chunks.append(chunk)
        return chunks
    except Exception as e:
        print(f"Error loading PCM file: {e}")
        sys.exit(1)

def measure_memory():
    """Get current memory usage"""
    process = psutil.Process(os.getpid())
    return process.memory_info().rss / 1024 / 1024  # Convert to MB

def main():
    args = parse_args()
    
    # Validate PCM file
    if not os.path.exists(args.pcm_file):
        print(f"Error: PCM file {args.pcm_file} not found")
        sys.exit(1)
    
    # Validate pace
    if args.pace <= 0:
        print("Error: Pace must be positive")
        sys.exit(1)
    
    print(f"Loading PCM file: {args.pcm_file}")
    chunks = load_pcm_file(args.pcm_file, args.chunk_size)
    print(f"Loaded {len(chunks)} chunks of {args.chunk_size} samples each")
    
    # Initialize inference worker
    print("Initializing inference worker...")
    worker.load_model()
    
    # Track metrics
    latencies = []
    memory_usage = []
    start_time = time.time()
    
    # Start with initial memory
    initial_memory = measure_memory()
    memory_usage.append(initial_memory)
    
    print(f"Initial memory usage: {initial_memory:.2f} MB")
    
    # Replay chunks
    print(f"Replaying at {args.pace}x speed...")
    memory_check_interval = 10  # Check memory every 10 chunks
    for i, chunk in enumerate(chunks):
        # Record start time
        chunk_start_time = time.time()
        
        # Process chunk
        try:
            result = worker.run_inference(chunk)
            # Record end time
            chunk_end_time = time.time()
            
            # Calculate latency
            latency = chunk_end_time - chunk_start_time
            latencies.append(latency)
            
            # Measure memory every N chunks to reduce overhead
            if i % memory_check_interval == 0:
                current_memory = measure_memory()
                memory_usage.append(current_memory)
            
            # Calculate sleep time for pacing based on audio duration, not latency
            sample_rate = 16000  # Assuming 16kHz sample rate
            desired_interval = len(chunk) / sample_rate / args.pace
            elapsed = chunk_end_time - chunk_start_time
            sleep_time = max(0, desired_interval - elapsed)
            if sleep_time > 0:
                time.sleep(sleep_time)
        except Exception as e:
            print(f"Error processing chunk {i+1}: {e}")
            break
    
    # Calculate summary statistics
    if latencies:
        avg_latency = np.mean(latencies)
        p95_latency = np.percentile(latencies, 95)
        p99_latency = np.percentile(latencies, 99)
        
        final_memory = memory_usage[-1]
        memory_growth = final_memory - initial_memory
        
        print("\n=== SUMMARY ===")
        print(f"Total chunks processed: {len(latencies)}")
        print(f"Average latency: {avg_latency:.4f}s")
        print(f"P95 latency: {p95_latency:.4f}s")
        print(f"P99 latency: {p99_latency:.4f}s")
        print(f"Memory growth: {memory_growth:.2f} MB")
        print(f"Total execution time: {time.time() - start_time:.2f}s")
        print(f"Peak memory usage: {max(memory_usage):.2f} MB")
    else:
        print("No chunks processed successfully")

if __name__ == "__main__":
    main()