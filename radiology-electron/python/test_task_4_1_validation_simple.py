import unittest
from unittest.mock import patch, MagicMock
from pathlib import Path
import tempfile
import os
import sys

# Add the project path to sys.path
sys.path.insert(0, str(Path(__file__).parent))

# Import the module we are testing
import inference_worker
from inference_worker import load_model


class TestModelValidation(unittest.TestCase):
    """Drive the REAL load_model() on the OpenVINO backend (pinned per-test;
    the conftest autouse fixture pins "sherpa") with MODEL_DIR pointed at a
    throwaway directory. The heavy compilation seams are MagicMocks so
    validate_model_files() runs for real and its real error strings surface."""

    def setUp(self):
        """Set up test fixtures before each test method."""
        self.temp_dir = tempfile.mkdtemp()
        self.temp_model_dir = Path(self.temp_dir) / "models" / "medasr-openvino"
        self.temp_model_dir.mkdir(parents=True, exist_ok=True)

    def tearDown(self):
        """Clean up after each test method."""
        import shutil
        shutil.rmtree(self.temp_dir, ignore_errors=True)

    def test_model_xml_missing(self):
        """load_model() raises RuntimeError with clear message when openvino_model.xml doesn't exist"""
        with patch.multiple(
            inference_worker,
            INFERENCE_BACKEND='openvino',
            MODEL_DIR=self.temp_model_dir,
            _model=None,
            _tokenizer=None,
            _is_hf_home_valid=MagicMock(return_value=False),
            manage_model_cache=MagicMock(return_value={}),
            _emit_progress=MagicMock(),
        ):
            # This should raise RuntimeError
            with self.assertRaises(RuntimeError) as context:
                load_model()

            error_message = str(context.exception)
            self.assertIn("OpenVINO model XML file not found or empty", error_message)
            self.assertIn(str(self.temp_model_dir / "openvino_model.xml"), error_message)

    def test_model_xml_zero_byte(self):
        """load_model() raises RuntimeError when openvino_model.xml is zero bytes"""
        # Create a zero-byte XML file
        xml_path = self.temp_model_dir / "openvino_model.xml"
        xml_path.write_text("")  # Ensure it's zero bytes

        with patch.multiple(
            inference_worker,
            INFERENCE_BACKEND='openvino',
            MODEL_DIR=self.temp_model_dir,
            _model=None,
            _tokenizer=None,
            _is_hf_home_valid=MagicMock(return_value=False),
            manage_model_cache=MagicMock(return_value={}),
            _emit_progress=MagicMock(),
        ):
            # This should raise RuntimeError
            with self.assertRaises(RuntimeError) as context:
                load_model()

            error_message = str(context.exception)
            self.assertIn("OpenVINO model XML file not found or empty", error_message)
            self.assertIn(str(xml_path), error_message)


if __name__ == '__main__':
    unittest.main()
