import unittest
from unittest.mock import patch, MagicMock
import tempfile
import os
from pathlib import Path
import sys

# Add the current directory to sys.path so we can import inference_worker
sys.path.insert(0, str(Path(__file__).parent))

import inference_worker


class TestModelValidation(unittest.TestCase):
    """Drive the REAL load_model() on the OpenVINO backend (pinned per-test;
    the conftest autouse fixture pins "sherpa") with MODEL_DIR pointed at a
    throwaway directory. The heavy compilation seams (compile_model,
    manage_model_cache, _is_hf_home_valid, _emit_progress) are MagicMocks, so
    validate_model_files() (inference_worker.py:1790-1834) runs for real and
    its real error strings are asserted."""

    def setUp(self):
        """Set up temporary directory for testing"""
        self.temp_model_dir = Path(tempfile.mkdtemp())
        self.load_contexts = lambda: patch.multiple(
            inference_worker,
            INFERENCE_BACKEND='openvino',
            MODEL_DIR=self.temp_model_dir,
            _model=None,
            _tokenizer=None,
            _is_hf_home_valid=MagicMock(return_value=False),
            manage_model_cache=MagicMock(return_value={}),
            _emit_progress=MagicMock(),
        )

    def tearDown(self):
        """Clean up temporary directory"""
        import shutil
        shutil.rmtree(self.temp_model_dir, ignore_errors=True)

    def _write_valid_xml_and_bin(self):
        xml_path = self.temp_model_dir / "openvino_model.xml"
        xml_path.write_text("<xml>content</xml>")
        bin_path = self.temp_model_dir / "openvino_model.bin"
        bin_path.write_text("binary content")

    def test_model_xml_missing(self):
        """load_model() raises RuntimeError with clear message when openvino_model.xml doesn't exist"""
        self._write_valid_xml_and_bin()
        (self.temp_model_dir / "openvino_model.xml").unlink()

        with self.load_contexts():
            with self.assertRaises(RuntimeError) as context:
                inference_worker.load_model()

            error_message = str(context.exception)
            self.assertIn("OpenVINO model XML file not found or empty", error_message)
            self.assertIn(str(self.temp_model_dir / "openvino_model.xml"), error_message)

    def test_model_xml_zero_byte(self):
        """load_model() raises RuntimeError when openvino_model.xml is zero bytes"""
        self._write_valid_xml_and_bin()
        (self.temp_model_dir / "openvino_model.xml").write_text("")  # zero bytes

        with self.load_contexts():
            with self.assertRaises(RuntimeError) as context:
                inference_worker.load_model()

            error_message = str(context.exception)
            self.assertIn("OpenVINO model XML file not found or empty", error_message)
            self.assertIn(str(self.temp_model_dir / "openvino_model.xml"), error_message)

    def test_model_bin_missing(self):
        """load_model() raises RuntimeError when openvino_model.bin doesn't exist"""
        self._write_valid_xml_and_bin()
        (self.temp_model_dir / "openvino_model.bin").unlink()

        with self.load_contexts():
            with self.assertRaises(RuntimeError) as context:
                inference_worker.load_model()

            error_message = str(context.exception)
            self.assertIn("OpenVINO model BIN file not found or empty", error_message)
            self.assertIn(str(self.temp_model_dir / "openvino_model.bin"), error_message)

    def test_model_bin_zero_byte(self):
        """load_model() raises RuntimeError when openvino_model.bin is zero bytes"""
        self._write_valid_xml_and_bin()
        (self.temp_model_dir / "openvino_model.bin").write_text("")  # zero bytes

        with self.load_contexts():
            with self.assertRaises(RuntimeError) as context:
                inference_worker.load_model()

            error_message = str(context.exception)
            self.assertIn("OpenVINO model BIN file not found or empty", error_message)
            self.assertIn(str(self.temp_model_dir / "openvino_model.bin"), error_message)

    def test_tokenizer_missing(self):
        """load_model() raises RuntimeError when tokenizer.json doesn't exist"""
        self._write_valid_xml_and_bin()

        with self.load_contexts():
            with self.assertRaises(RuntimeError) as context:
                inference_worker.load_model()

            error_message = str(context.exception)
            self.assertIn("Tokenizer file not found", error_message)
            self.assertIn(str(self.temp_model_dir / "tokenizer.json"), error_message)

    def test_tokenizer_invalid_json(self):
        """load_model() raises RuntimeError when tokenizer.json is not valid JSON"""
        self._write_valid_xml_and_bin()
        (self.temp_model_dir / "tokenizer.json").write_text("invalid json content")

        with self.load_contexts():
            with self.assertRaises(RuntimeError) as context:
                inference_worker.load_model()

            error_message = str(context.exception)
            self.assertIn("Tokenizer file is corrupted or unreadable", error_message)
            self.assertIn(str(self.temp_model_dir / "tokenizer.json"), error_message)

    def test_all_files_valid(self):
        """load_model() proceeds past validation when all files exist and are valid"""
        self._write_valid_xml_and_bin()
        (self.temp_model_dir / "tokenizer.json").write_text('{"test": "valid"}')

        mock_compile = MagicMock()
        with self.load_contexts(), patch.object(
            inference_worker, "compile_model", mock_compile
        ):
            # Should not raise; compilation is handed off to compile_model
            result = inference_worker.load_model()
            self.assertIsNone(result)
            mock_compile.assert_called_once()
            self.assertEqual(mock_compile.call_args[0][0], self.temp_model_dir)

    def test_error_messages_helpful(self):
        """error messages include file path and reason (missing vs. corrupted)"""
        self._write_valid_xml_and_bin()
        (self.temp_model_dir / "openvino_model.xml").unlink()

        with self.load_contexts():
            with self.assertRaises(RuntimeError) as context:
                inference_worker.load_model()

            error_message = str(context.exception)
            self.assertIn("openvino_model.xml", error_message)
            self.assertIn("not found or empty", error_message)
            self.assertIn("The model bundle is incomplete or corrupted", error_message)


if __name__ == '__main__':
    unittest.main()
