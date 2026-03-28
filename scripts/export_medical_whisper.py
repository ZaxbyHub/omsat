#!/usr/bin/env python3
"""
Export script for Johnyquest7/whisper-small-finetuned-medical3 to OpenVINO.

This script downloads the Hugging Face model and exports it to OpenVINO format
for offline use in the Radiology Transcriber application.

Usage:
    python scripts/export_medical_whisper.py

Output:
    - Exports model to radiology-electron/data/models/whisper-small-medical3-ov/
    - Bundles processor files (tokenizer, feature extractor, config)

Prerequisites:
    pip install optimum[openvino] transformers

Model Versioning:
    The MODEL_REVISION constant pins the model to a specific git revision for
    reproducibility. Set to "main" for the latest version, or use a specific
    commit hash (e.g., "a1b2c3d4...") for an exact pinned version. This ensures
    the exported model remains consistent across multiple export runs.

Note:
    This script requires internet access and should only be run during
    build/packaging time, NOT at runtime. The exported model is then
    bundled with the installer for offline use.
"""

import os
import sys
from pathlib import Path

# Model configuration
MODEL_ID = "Johnyquest7/whisper-small-finetuned-medical3"
# Revision pin: use "main" for latest, or a specific commit hash for reproducibility
MODEL_REVISION = "main"
OUTPUT_DIR = (
    Path(__file__).parent.parent
    / "radiology-electron"
    / "data"
    / "models"
    / "whisper-small-medical3-ov"
)


def main():
    print("=" * 70)
    print("Medical Whisper Model Export to OpenVINO")
    print("=" * 70)
    print(f"Source: {MODEL_ID}")
    print(f"Revision: {MODEL_REVISION}")
    print(f"Output: {OUTPUT_DIR}")
    print()

    # Ensure output directory exists
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    print(f"[1/5] Output directory ready: {OUTPUT_DIR}")

    # Import required libraries
    try:
        from optimum.intel import OVModelForSpeechSeq2Seq
        from transformers import AutoProcessor

        print("[2/5] Libraries imported successfully")
    except ImportError as e:
        print(f"ERROR: Failed to import required libraries: {e}")
        print("Install with: pip install optimum[openvino] transformers")
        sys.exit(1)

    # Download and export processor
    print(f"[3/5] Downloading processor from {MODEL_ID} (revision={MODEL_REVISION})...")
    try:
        processor = AutoProcessor.from_pretrained(MODEL_ID, revision=MODEL_REVISION)
        processor.save_pretrained(OUTPUT_DIR)
        print(f"      Processor saved to {OUTPUT_DIR}")
    except Exception as e:
        print(f"ERROR: Failed to download/save processor: {e}")
        sys.exit(1)

    # Download and export model to OpenVINO
    print(
        f"[4/5] Downloading and exporting model to OpenVINO (revision={MODEL_REVISION})..."
    )
    print("      This may take several minutes depending on your connection...")
    try:
        # export=True triggers the OpenVINO conversion
        model = OVModelForSpeechSeq2Seq.from_pretrained(
            MODEL_ID,
            revision=MODEL_REVISION,
            export=True,
            device="CPU",
            ov_config={"PERFORMANCE_HINT": "LATENCY", "NUM_STREAMS": "1"},
        )
        model.save_pretrained(OUTPUT_DIR)
        print(f"      Model exported to {OUTPUT_DIR}")
    except Exception as e:
        print(f"ERROR: Failed to export model: {e}")
        sys.exit(1)

    # Verify export
    print("[5/5] Verifying export...")
    xml_files = list(OUTPUT_DIR.glob("*.xml"))
    bin_files = list(OUTPUT_DIR.glob("*.bin"))

    if xml_files and bin_files:
        print(
            f"      Found {len(xml_files)} .xml file(s) and {len(bin_files)} .bin file(s)"
        )
        print("      Export verified successfully!")
    else:
        print("      WARNING: Expected .xml and .bin files not found!")
        print("      The export may have failed.")
        sys.exit(1)

    print()
    print("=" * 70)
    print("Export Complete!")
    print("=" * 70)
    print()
    print("Next steps for bundling:")
    print(f"  1. Verify the exported files in: {OUTPUT_DIR}")
    print("  2. Include the entire 'data/models/whisper-small-medical3-ov/' folder")
    print("     in your Electron app bundle (asar or separate resource)")
    print("  3. Ensure the LICENSE.txt is present in:")
    print(
        "     radiology-electron/third_party/Johnyquest7-whisper-small-finetuned-medical3/"
    )
    print()
    print("The application will load this model offline at runtime.")
    print()


if __name__ == "__main__":
    main()
