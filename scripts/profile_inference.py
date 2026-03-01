#!/usr/bin/env python3
"""
Profiling script for OpenVINO model inference latency.
This script loads the model and runs inference on dummy tensors with different frame lengths
to measure latency and save results to dist/phase5_profile.json.
"""

import os
import sys
import json
import time
import logging
from pathlib import Path
import numpy as np

# Configure logging
log_level = os.getenv("LOG_LEVEL", "INFO").upper()
logging.basicConfig(
    level=getattr(logging, log_level, logging.INFO),
    format='%(asctime)s [%(levelname)s] %(message)s'
)
logger = logging.getLogger("profile_inference")

def profile_inference():
    """Run profiling on OpenVINO model with different frame lengths."""
    
    # Add the parent directory to path so we can import the inference worker
    sys.path.insert(0, 'radiology-electron/python')
    
    # Import the inference worker module
    import inference_worker
    
    # Load the model
    logger.info("Loading model...")
    inference_worker.load_model()
    
    # Get the OV_CONFIG_MODE environment variable
    ov_config_mode = os.getenv("OV_CONFIG_MODE", "tuned")
    logger.info(f"Using OV_CONFIG_MODE: {ov_config_mode}")
    
    # Frame lengths to test
    frame_lengths = [50, 100, 200, 400]
    
    results = []
    
    # Create dummy tensors with different frame lengths
    for frame_len in frame_lengths:
        # Create dummy audio features (batch_size=1, time_steps=frame_len, features=128)
        dummy_features = np.random.randn(1, frame_len, 128).astype(np.float32)
        
        # Run inference multiple times to get stable timing
        num_runs = 5
        latencies = []
        
        for i in range(num_runs):
            start_time = time.time()
            try:
                # Run the model inference
                result = inference_worker._model({"input_features": dummy_features})
                end_time = time.time()
                latency = (end_time - start_time) * 1000  # Convert to milliseconds
                latencies.append(latency)
                logger.info(f"Frame length {frame_len}: Run {i+1} latency = {latency:.2f} ms")
            except Exception as e:
                logger.error(f"Error during inference for frame length {frame_len}: {e}")
                break
        
        if latencies:
            avg_latency = sum(latencies) / len(latencies)
            results.append({
                "frame_length": frame_len,
                "average_latency_ms": round(avg_latency, 2),
                "min_latency_ms": round(min(latencies), 2),
                "max_latency_ms": round(max(latencies), 2),
                "num_runs": num_runs
            })
    
    # Save results to dist/phase5_profile.json
    dist_dir = Path("dist")
    dist_dir.mkdir(exist_ok=True)
    
    profile_data = {
        "config_mode": ov_config_mode,
        "results": results,
        "timestamp": time.time()
    }
    
    output_file = dist_dir / "phase5_profile.json"
    with open(output_file, 'w') as f:
        json.dump(profile_data, f, indent=2)
    
    logger.info(f"Profiling results saved to {output_file}")
    logger.info(f"Profile data: {profile_data}")
    
    return profile_data

if __name__ == "__main__":
    profile_inference()