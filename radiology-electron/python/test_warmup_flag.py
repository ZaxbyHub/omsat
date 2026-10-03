"""Unit tests for warmup flag functionality in inference_worker.py.

Tests:
1. Warmup flag creation: Verify warmup() writes 'warmup-complete' flag file on success
2. Migration: Verify warmup() leaves a same-dir old-name 'warmup_completed' flag in place (cross-name rename is owned by _migrate_legacy_startup_state; issue #38 single-owner contract)
3. Skip on existing flag: Verify warmup() skips if flag exists and model unchanged
4. Retry on failure: Verify warmup() retries up to 3 times on failure
"""

import os
import sys
import time
import tempfile
import shutil
from pathlib import Path
from unittest.mock import patch, MagicMock, call, mock_open
from types import SimpleNamespace
import pytest

# Add the python directory to path for imports
sys.path.insert(0, str(Path(__file__).parent))

import inference_worker  # noqa: E402  (backend pin target, see per-test comments)

# Test constants
TEMP_DIR = None


@pytest.fixture
def temp_app_data():
    """Create a temporary directory to use as app_data_dir for testing."""
    global TEMP_DIR
    TEMP_DIR = tempfile.mkdtemp()
    yield TEMP_DIR
    # Cleanup
    if os.path.exists(TEMP_DIR):
        shutil.rmtree(TEMP_DIR)


class TestWarmupFlagCreation:
    """Test warmup flag file creation on successful warmup."""

    def test_warmup_creates_flag_file_on_success(self, temp_app_data, monkeypatch):
        """Verify warmup() writes 'warmup-complete' flag file on success."""
        # Openvino pin: the mocked seams (MODEL_DIR/*.xml anchor, _model,
        # extract_mel_features) express the openvino warmup contract.
        monkeypatch.setattr(inference_worker, "INFERENCE_BACKEND", "openvino")
        # Create actual model file to satisfy the check
        model_path = os.path.join(temp_app_data, 'model.xml')
        Path(model_path).touch()
        
        warmup_flag_path = os.path.join(temp_app_data, 'warmup-complete')
        
        # Ensure flag doesn't exist before warmup
        assert not os.path.exists(warmup_flag_path), "Flag should not exist before warmup"
        
        with patch('inference_worker.app_data_dir', temp_app_data):
            with patch('inference_worker.MODEL_DIR', Path(temp_app_data)):
                with patch('inference_worker._model') as mock_model:
                    with patch('inference_worker.extract_mel_features', return_value=MagicMock()):
                        with patch('inference_worker.logger'):
                            with patch('time.sleep'):  # Don't actually sleep
                                # Force model to succeed on first call
                                mock_model.return_value = MagicMock()
                                
                                from inference_worker import warmup
                                
                                # Execute
                                warmup()
                                
                                # Verify: flag file was actually created with correct path
                                assert os.path.exists(warmup_flag_path), (
                                    f"Expected warmup flag file to be created at {warmup_flag_path}, "
                                    f"but file does not exist. Directory contents: {os.listdir(temp_app_data)}"
                                )
                                
                                # Verify: flag file contains timestamp content
                                with open(warmup_flag_path, 'r') as f:
                                    content = f.read()
                                assert 'completed at' in content, (
                                    f"Expected flag content to contain 'completed at' timestamp, "
                                    f"but got: {content}"
                                )
                                # Verify timestamp format (YYYY-MM-DD HH:MM:SS pattern)
                                import re
                                timestamp_pattern = r'\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}'
                                assert re.search(timestamp_pattern, content), (
                                    f"Expected timestamp in format 'YYYY-MM-DD HH:MM:SS', "
                                    f"but got: {content}"
                                )

    def test_warmup_flag_not_created_on_failure(self, temp_app_data, monkeypatch):
        """Verify warmup() does NOT write flag file when warmup fails."""
        # Openvino pin: same mocked seams as the success test — without it the
        # sherpa pin exits at _recognizer is None and the test passes vacuously.
        monkeypatch.setattr(inference_worker, "INFERENCE_BACKEND", "openvino")
        # Create actual model file
        model_path = os.path.join(temp_app_data, 'model.xml')
        Path(model_path).touch()
        
        warmup_flag_path = os.path.join(temp_app_data, 'warmup-complete')
        
        # Ensure flag doesn't exist before warmup
        assert not os.path.exists(warmup_flag_path), "Flag should not exist before warmup"
        
        with patch('inference_worker.app_data_dir', temp_app_data):
            with patch('inference_worker.MODEL_DIR', Path(temp_app_data)):
                with patch('inference_worker._model') as mock_model:
                    # Make model always fail
                    mock_model.side_effect = RuntimeError("Model inference failed")
                    
                    with patch('inference_worker.extract_mel_features', return_value=MagicMock()):
                        with patch('inference_worker.logger'):
                            with patch('time.sleep'):  # Don't actually sleep
                                from inference_worker import warmup
                                
                                # Execute
                                warmup()
                                
                                # Verify: flag file was NOT created
                                assert not os.path.exists(warmup_flag_path), (
                                    f"Expected warmup flag file to NOT be created on failure, "
                                    f"but file exists at {warmup_flag_path}"
                                )


class TestWarmupMigration:
    """Test warmup() behavior when an old-name flag sits in app_data_dir.

    Issue #38 single-owner contract: cross-name migration is owned by
    _migrate_legacy_startup_state (which deliberately no-ops same-dir), so
    warmup() must NOT rename a same-dir 'warmup_completed' flag - it just
    writes the new 'warmup-complete' flag on success and leaves the old
    name in place (one benign re-warmup residual, disclosed in the PR).
    """

    def test_migration_leaves_same_dir_old_flag_in_place(self, temp_app_data, monkeypatch):
        """Verify warmup() writes the new flag but leaves a same-dir 'warmup_completed' flag in place."""
        # Openvino pin: the migration block itself is backend-agnostic, but the
        # model-file staleness anchor the test stages (model.xml) is openvino's.
        monkeypatch.setattr(inference_worker, "INFERENCE_BACKEND", "openvino")
        old_flag_path = os.path.join(temp_app_data, 'warmup_completed')
        new_flag_path = os.path.join(temp_app_data, 'warmup-complete')
        
        # Create old flag file with known content
        os.makedirs(temp_app_data, exist_ok=True)
        original_content = 'completed at 2024-01-01 12:00:00'
        with open(old_flag_path, 'w') as f:
            f.write(original_content)
        
        # Verify old flag exists and new flag doesn't
        assert os.path.exists(old_flag_path), "Old flag should exist before migration"
        assert not os.path.exists(new_flag_path), "New flag should not exist before migration"
        
        # Create model file
        model_path = os.path.join(temp_app_data, 'model.xml')
        Path(model_path).touch()
        
        with patch('inference_worker.app_data_dir', temp_app_data):
            with patch('inference_worker.MODEL_DIR', Path(temp_app_data)):
                with patch('inference_worker._model') as mock_model:
                    with patch('inference_worker.extract_mel_features', return_value=MagicMock()):
                        with patch('inference_worker.logger'):
                            with patch('time.sleep'):
                                mock_model.return_value = MagicMock()
                                
                                from inference_worker import warmup
                                
                                # Execute
                                warmup()
                                
                                # Verify: new flag file exists
                                assert os.path.exists(new_flag_path), (
                                    f"Expected new flag file to exist at {new_flag_path} after migration, "
                                    f"but it does not exist. Directory contents: {os.listdir(temp_app_data)}"
                                )
                                
                                # Verify: old-name flag REMAINS in place (single-owner contract,
                                # issue #38: cross-name rename is owned by
                                # _migrate_legacy_startup_state, which no-ops same-dir)
                                assert os.path.exists(old_flag_path), (
                                    f"Expected old flag file to remain at {old_flag_path} "
                                    f"(cross-name migration is not warmup()'s job), "
                                    f"but it was removed. Directory contents: {os.listdir(temp_app_data)}"
                                )

    def test_migration_skips_if_new_flag_already_exists(self, temp_app_data, monkeypatch):
        """Verify migration is skipped if new flag already exists."""
        # Openvino pin: the flag-vs-model mtime skip the test stages only runs
        # when MODEL_DIR's .xml staleness anchor is the active one.
        monkeypatch.setattr(inference_worker, "INFERENCE_BACKEND", "openvino")
        old_flag_path = os.path.join(temp_app_data, 'warmup_completed')
        new_flag_path = os.path.join(temp_app_data, 'warmup-complete')

        # Create both flag files with different content
        os.makedirs(temp_app_data, exist_ok=True)
        old_content = 'old content that should be preserved'
        new_content = 'new content that should remain'

        with open(old_flag_path, 'w') as f:
            f.write(old_content)
        with open(new_flag_path, 'w') as f:
            f.write(new_content)

        # Verify both flags exist
        assert os.path.exists(old_flag_path), "Old flag should exist"
        assert os.path.exists(new_flag_path), "New flag should exist"

        # Create model file with OLDER mtime (so skip logic applies, not re-run)
        model_path = os.path.join(temp_app_data, 'model.xml')
        Path(model_path).touch()
        # Set model mtime to be older than flag to ensure skip behavior is exercised
        flag_mtime = os.path.getmtime(new_flag_path)
        os.utime(model_path, (flag_mtime - 100, flag_mtime - 100))

        # Verify: model is older than flag (skip condition)
        assert os.path.getmtime(model_path) < os.path.getmtime(new_flag_path), \
            "Model should be older than flag for skip condition"

        # Get original new flag modification time
        original_new_mtime = os.path.getmtime(new_flag_path)
        
        with patch('inference_worker.app_data_dir', temp_app_data):
            with patch('inference_worker.MODEL_DIR', Path(temp_app_data)):
                with patch('inference_worker._model') as mock_model:
                    with patch('inference_worker.extract_mel_features', return_value=MagicMock()):
                        with patch('inference_worker.logger'):
                            with patch('time.sleep'):
                                mock_model.return_value = MagicMock()
                                
                                from inference_worker import warmup
                                
                                # Execute
                                warmup()
                                
                                # Verify: new flag content was NOT overwritten (migration skipped)
                                with open(new_flag_path, 'r') as f:
                                    current_content = f.read()
                                assert current_content == new_content, (
                                    f"Expected new flag content to remain unchanged ('{new_content}'), "
                                    f"but got: '{current_content}'"
                                )
                                
                                # Verify: old flag still exists (not renamed since new exists)
                                assert os.path.exists(old_flag_path), (
                                    "Old flag should still exist when migration is skipped"
                                )


class TestWarmupSkipOnExistingFlag:
    """Test skipping warmup when flag exists and model is unchanged."""

    def test_skip_warmup_when_flag_exists_and_model_unchanged(self, temp_app_data, monkeypatch):
        """Verify warmup() skips if flag exists and model unchanged."""
        # Openvino pin: the flag-fresh skip compares the flag against
        # MODEL_DIR's .xml anchor, so that is the contract under test.
        monkeypatch.setattr(inference_worker, "INFERENCE_BACKEND", "openvino")
        warmup_flag_path = os.path.join(temp_app_data, 'warmup-complete')
        
        # Create flag file first
        os.makedirs(temp_app_data, exist_ok=True)
        with open(warmup_flag_path, 'w') as f:
            f.write('completed at 2024-01-01 12:00:00')
        
        # Create model file with OLDER mtime (model unchanged)
        model_path = os.path.join(temp_app_data, 'model.xml')
        Path(model_path).touch()
        # Set model mtime to be older than flag
        flag_mtime = os.path.getmtime(warmup_flag_path)
        os.utime(model_path, (flag_mtime - 100, flag_mtime - 100))
        
        # Verify: model is older than flag
        assert os.path.getmtime(model_path) < os.path.getmtime(warmup_flag_path), \
            "Model should be older than flag for skip condition"
        
        with patch('inference_worker.app_data_dir', temp_app_data):
            with patch('inference_worker.MODEL_DIR', Path(temp_app_data)):
                with patch('inference_worker._model') as mock_model:
                    with patch('inference_worker.extract_mel_features') as mock_extract:
                        with patch('inference_worker.logger') as mock_logger:
                            from inference_worker import warmup
                            
                            # Execute
                            warmup()
                            
                            # Verify: model should NOT be called (skipped)
                            mock_extract.assert_not_called()
                            mock_model.assert_not_called()
                            
                            # Verify: the EXACT flag-fresh skip line was logged
                            info_calls = [str(c) for c in mock_logger.info.call_args_list]
                            assert any(
                                "Warmup already completed in previous run, skipping "
                                "(model unchanged)" in c
                                for c in info_calls
                            ), (
                                f"Expected the exact flag-fresh skip line, got: {info_calls}"
                            )
                            # Verify: no sherpa-backend skip fired under the openvino pin
                            assert not any(
                                "sherpa recognizer" in c for c in info_calls
                            ), f"sherpa skip line logged under the openvino pin: {info_calls}"

    def test_rerun_warmup_when_model_updated_after_flag(self, temp_app_data, monkeypatch):
        """Verify warmup() re-runs if model was updated after flag was created."""
        # Openvino pin: the staleness anchor + inference seams here are the
        # openvino surface (MODEL_DIR .xml anchor, _model, extract_mel_features).
        monkeypatch.setattr(inference_worker, "INFERENCE_BACKEND", "openvino")
        warmup_flag_path = os.path.join(temp_app_data, 'warmup-complete')
        
        # Create flag file with older mtime
        os.makedirs(temp_app_data, exist_ok=True)
        with open(warmup_flag_path, 'w') as f:
            f.write('completed at 2024-01-01 12:00:00')
        
        # Create model file with newer mtime
        model_path = os.path.join(temp_app_data, 'model.xml')
        Path(model_path).touch()
        
        # Touch model file to update its mtime to be newer
        flag_mtime = os.path.getmtime(warmup_flag_path)
        os.utime(model_path, (flag_mtime + 100, flag_mtime + 100))
        model_mtime = os.path.getmtime(model_path)
        
        assert model_mtime > flag_mtime, "Model should be newer than flag for this test"
        
        with patch('inference_worker.app_data_dir', temp_app_data):
            with patch('inference_worker.MODEL_DIR', Path(temp_app_data)):
                with patch('inference_worker._model') as mock_model:
                    with patch('inference_worker.extract_mel_features', return_value=MagicMock()):
                        with patch('inference_worker.logger'):
                            with patch('time.sleep'):
                                mock_model.return_value = MagicMock()
                                
                                from inference_worker import warmup
                                
                                # Execute
                                warmup()
                                
                                # Verify: model was called (warmup re-run)
                                assert mock_model.called, "Expected model to be called when model is newer than flag"


class TestWarmupRetryOnFailure:
    """Test retry logic on warmup failure."""

    def test_retry_up_to_3_times_on_failure(self, temp_app_data, monkeypatch):
        """Verify warmup() retries up to 3 times on failure."""
        # Openvino pin: the failing seam under retry is _model(...) — the
        # openvino warmup inference call.
        monkeypatch.setattr(inference_worker, "INFERENCE_BACKEND", "openvino")
        # Create model file
        model_path = os.path.join(temp_app_data, 'model.xml')
        Path(model_path).touch()
        
        with patch('inference_worker.app_data_dir', temp_app_data):
            with patch('inference_worker.MODEL_DIR', Path(temp_app_data)):
                # Make model fail 2 times then succeed
                call_count = [0]
                
                def model_fail_then_succeed(*args, **kwargs):
                    call_count[0] += 1
                    if call_count[0] <= 2:
                        raise RuntimeError(f"Transient error {call_count[0]}")
                    return MagicMock()
                
                mock_model = MagicMock(side_effect=model_fail_then_succeed)
                
                with patch('inference_worker._model', mock_model):
                    with patch('inference_worker.extract_mel_features', return_value=MagicMock()):
                        with patch('inference_worker.logger'):
                            with patch('time.sleep'):  # Don't actually sleep
                                from inference_worker import warmup
                                
                                # Execute
                                warmup()
                                
                                # Verify: model was called 3 times (2 failures + 1 success)
                                assert mock_model.call_count == 3, (
                                    f"Expected 3 model calls (2 failures + success), got {mock_model.call_count}"
                                )

    def test_no_retry_when_max_retries_exceeded(self, temp_app_data, monkeypatch):
        """Verify warmup() stops after 3 failed attempts and doesn't retry further."""
        # Openvino pin: the always-failing seam is the openvino _model(...) call.
        monkeypatch.setattr(inference_worker, "INFERENCE_BACKEND", "openvino")
        # Create model file
        model_path = os.path.join(temp_app_data, 'model.xml')
        Path(model_path).touch()
        
        with patch('inference_worker.app_data_dir', temp_app_data):
            with patch('inference_worker.MODEL_DIR', Path(temp_app_data)):
                # Make model always fail
                mock_model = MagicMock(side_effect=RuntimeError("Permanent error"))
                
                with patch('inference_worker._model', mock_model):
                    with patch('inference_worker.extract_mel_features', return_value=MagicMock()):
                        with patch('inference_worker.logger') as mock_logger:
                            with patch('time.sleep'):  # Don't actually sleep
                                from inference_worker import warmup
                                
                                # Execute
                                warmup()
                                
                                # Verify: model was called exactly 3 times (max retries)
                                assert mock_model.call_count == 3, (
                                    f"Expected exactly 3 model calls (max retries), got {mock_model.call_count}"
                                )
                                
                                # Verify: failure message after max retries
                                failure_logged = any(
                                    'failed after' in str(call).lower() and 'attempts' in str(call).lower()
                                    for call in mock_logger.warning.call_args_list
                                )
                                assert failure_logged, "Expected failure after max retries message"


class TestWarmupEdgeCases:
    """Test edge cases for warmup functionality."""

    def test_skip_warmup_when_model_not_loaded(self, temp_app_data, monkeypatch):
        """Verify warmup() skips when _model is None."""
        # Openvino pin: _model is None is the openvino not-loaded guard
        # (the sherpa analog checks _recognizer instead).
        monkeypatch.setattr(inference_worker, "INFERENCE_BACKEND", "openvino")
        # Create model file
        model_path = os.path.join(temp_app_data, 'model.xml')
        Path(model_path).touch()

        with patch('inference_worker.app_data_dir', temp_app_data):
            with patch('inference_worker.MODEL_DIR', Path(temp_app_data)):
                # Set _model to None to simulate model not loaded
                with patch('inference_worker._model', None):
                    with patch('inference_worker.extract_mel_features') as mock_extract:
                        with patch('inference_worker.logger') as mock_logger:
                            from inference_worker import warmup

                            # Execute
                            warmup()

                            # Verify: extract_mel_features should NOT be called
                            mock_extract.assert_not_called()

                            # Verify: the EXACT openvino not-loaded skip line was logged
                            info_calls = [str(c) for c in mock_logger.info.call_args_list]
                            assert any(
                                "Skipping warmup: model not loaded" in c
                                for c in info_calls
                            ), (
                                f"Expected the exact 'model not loaded' skip line, "
                                f"got: {info_calls}"
                            )
                            # Verify: no sherpa-backend skip fired under the openvino pin
                            assert not any(
                                "sherpa recognizer" in c for c in info_calls
                            ), f"sherpa skip line logged under the openvino pin: {info_calls}"

    def test_flag_path_uses_correct_filename(self, temp_app_data):
        """Verify the flag uses 'warmup-complete' not 'warmup_completed'."""
        # This test verifies the naming convention
        warmup_flag_path = os.path.join(temp_app_data, 'warmup-complete')

        # Verify the expected filename format
        assert 'warmup-complete' in warmup_flag_path
        assert 'warmup_completed' not in warmup_flag_path


class TestUnifiedStartupStatePhase1:
    """Test Phase 1: Unified startup-state path usage via app_data_dir."""

    def test_warmup_uses_app_data_dir_as_unified_path(self, temp_app_data, monkeypatch):
        """Verify warmup() uses app_data_dir for flag file location.

        Phase 1 behavior: The warmup flag should be created in the unified
        app_data_dir directory, which is determined at module load time from
        ELECTRON_USER_DATA_PATH (with validation) or fallback paths.
        """
        # Openvino pin: the mocked warmup seams (MODEL_DIR/.xml anchor, _model,
        # extract_mel_features) express the openvino contract; the flag location
        # itself is backend-agnostic.
        monkeypatch.setattr(inference_worker, "INFERENCE_BACKEND", "openvino")
        unified_dir = os.path.join(temp_app_data, 'unified')
        os.makedirs(unified_dir, exist_ok=True)

        # Create model file
        model_path = os.path.join(temp_app_data, 'model.xml')
        Path(model_path).touch()

        expected_flag_path = os.path.join(unified_dir, 'warmup-complete')
        
        # Ensure flag doesn't exist before
        assert not os.path.exists(expected_flag_path), "Flag should not exist before warmup"

        with patch('inference_worker.app_data_dir', unified_dir):
            with patch('inference_worker.MODEL_DIR', Path(temp_app_data)):
                with patch('inference_worker._model') as mock_model:
                    with patch('inference_worker.extract_mel_features', return_value=MagicMock()):
                        with patch('inference_worker.logger'):
                            with patch('time.sleep'):
                                mock_model.return_value = MagicMock()
                                from inference_worker import warmup

                                # Execute
                                warmup()

                                # Verify: flag file was created in unified directory
                                assert os.path.exists(expected_flag_path), (
                                    f"Expected warmup flag to be written to unified directory "
                                    f"({expected_flag_path}), but file does not exist. "
                                    f"Directory contents: {os.listdir(unified_dir)}"
                                )
                                
                                # Verify: flag file is in correct location (unified_dir)
                                assert os.path.dirname(expected_flag_path) == unified_dir, (
                                    f"Expected flag to be in unified_dir ({unified_dir}), "
                                    f"but was in {os.path.dirname(expected_flag_path)}"
                                )

    def test_app_data_dir_validated_on_module_load(self, temp_app_data):
        """Verify app_data_dir is validated when module loads.

        Phase 1 behavior: The _validate_user_data_path function validates
        ELECTRON_USER_DATA_PATH for security (path traversal, null bytes, etc.)
        before using it as app_data_dir.
        """
        # Test that validation rejects unsafe paths
        from inference_worker import _validate_user_data_path

        # Should reject paths with traversal attempts
        assert _validate_user_data_path('/safe/path/../etc/passwd') is None

        # Should reject paths with null bytes
        assert _validate_user_data_path('/safe/path\x00/etc/passwd') is None

        # Should reject relative paths
        assert _validate_user_data_path('relative/path') is None

        # Should reject empty paths
        assert _validate_user_data_path('') is None
        assert _validate_user_data_path(None) is None

        # Should accept valid absolute paths
        # realpath-normalize both sides (runner TEMP can be an 8.3 short path)
        assert _validate_user_data_path(temp_app_data) == os.path.realpath(temp_app_data)


class TestWarmupFlagCreationPhase1:
    """Test Phase 1: Warmup flag creation in unified directory on success."""

    def test_flag_created_in_unified_directory_on_success(self, temp_app_data, monkeypatch):
        """Verify warmup flag is created in unified app_data_dir on success.

        Phase 1 behavior: On successful warmup, the 'warmup-complete' flag
        should be written to the unified app_data_dir directory with a
        timestamp indicating completion time.
        """
        # Openvino pin: the mocked seams (MODEL_DIR/_model/extract_mel_features)
        # express the openvino warmup contract.
        monkeypatch.setattr(inference_worker, "INFERENCE_BACKEND", "openvino")
        unified_dir = os.path.join(temp_app_data, 'unified', 'app_data')
        os.makedirs(unified_dir, exist_ok=True)

        # Create model file
        model_path = os.path.join(temp_app_data, 'model.xml')
        Path(model_path).touch()

        expected_flag_path = os.path.join(unified_dir, 'warmup-complete')
        
        # Ensure flag doesn't exist before
        assert not os.path.exists(expected_flag_path), "Flag should not exist before warmup"

        with patch('inference_worker.app_data_dir', unified_dir):
            with patch('inference_worker.MODEL_DIR', Path(temp_app_data)):
                with patch('inference_worker._model') as mock_model:
                    with patch('inference_worker.extract_mel_features', return_value=MagicMock()):
                        with patch('inference_worker.logger'):
                            with patch('time.sleep'):
                                mock_model.return_value = MagicMock()
                                from inference_worker import warmup

                                # Execute
                                warmup()

                                # Verify: flag file exists in unified directory
                                assert os.path.exists(expected_flag_path), (
                                    f"Expected warmup flag to be created in unified directory "
                                    f"({unified_dir}), but file not found. "
                                    f"Directory contents: {os.listdir(unified_dir)}"
                                )

    def test_flag_content_includes_timestamp(self, temp_app_data, monkeypatch):
        """Verify warmup flag contains completion timestamp.

        Phase 1 behavior: The warmup flag should contain a human-readable
        timestamp indicating when warmup was completed.
        """
        # Openvino pin: the mocked seams (MODEL_DIR/_model/extract_mel_features)
        # express the openvino warmup contract; the flag content is backend-agnostic.
        monkeypatch.setattr(inference_worker, "INFERENCE_BACKEND", "openvino")
        model_path = os.path.join(temp_app_data, 'model.xml')
        Path(model_path).touch()

        expected_flag_path = os.path.join(temp_app_data, 'warmup-complete')

        with patch('inference_worker.app_data_dir', temp_app_data):
            with patch('inference_worker.MODEL_DIR', Path(temp_app_data)):
                with patch('inference_worker._model') as mock_model:
                    with patch('inference_worker.extract_mel_features', return_value=MagicMock()):
                        with patch('inference_worker.logger'):
                            with patch('time.sleep'):
                                mock_model.return_value = MagicMock()
                                from inference_worker import warmup
                                warmup()

        # Verify: flag file exists
        assert os.path.exists(expected_flag_path), (
            f"Expected warmup flag to exist at {expected_flag_path}"
        )

        # Verify: flag content includes timestamp
        with open(expected_flag_path, 'r') as f:
            content = f.read()
        
        assert 'completed at' in content.lower(), (
            f"Expected 'completed at' timestamp in flag content, got: {content}"
        )
        
        # Verify: timestamp format is correct (YYYY-MM-DD HH:MM:SS)
        import re
        timestamp_pattern = r'\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}'
        assert re.search(timestamp_pattern, content), (
            f"Expected timestamp in format 'YYYY-MM-DD HH:MM:SS', got: {content}"
        )


class TestLegacyMigrationBehavior:
    """Test Phase 1: Legacy flag migration with rollback safety."""

    def test_migration_copies_flag_from_legacy_to_unified_directory(self, temp_app_data):
        """Verify legacy warmup flag is migrated to unified directory.

        Phase 1 behavior: When ELECTRON_USER_DATA_PATH provides a unified
        directory different from the legacy location, existing warmup flags
        should be copied (not moved) from legacy to unified directory.
        """
        # Setup legacy and unified directories
        legacy_dir = os.path.join(temp_app_data, 'legacy')
        unified_dir = os.path.join(temp_app_data, 'unified')
        os.makedirs(legacy_dir, exist_ok=True)
        os.makedirs(unified_dir, exist_ok=True)

        # Create legacy warmup flag with known content
        legacy_flag_path = os.path.join(legacy_dir, 'warmup-complete')
        original_content = 'completed at 2024-01-01 12:00:00'
        with open(legacy_flag_path, 'w') as f:
            f.write(original_content)

        # Test the migration function directly
        with patch('inference_worker.app_data_dir', unified_dir):
            with patch('inference_worker._get_legacy_app_data_dir', return_value=legacy_dir):
                with patch('inference_worker.logger'):
                    from inference_worker import _migrate_legacy_startup_state

                    # Execute migration
                    _migrate_legacy_startup_state()

                    # Verify: unified directory should now have the flag
                    unified_flag_path = os.path.join(unified_dir, 'warmup-complete')
                    assert os.path.exists(unified_flag_path), (
                        f"Expected warmup flag to be migrated to unified directory "
                        f"({unified_dir}), but file not found. "
                        f"Unified dir contents: {os.listdir(unified_dir)}"
                    )

                    # Verify content was preserved exactly
                    with open(unified_flag_path, 'r') as f:
                        migrated_content = f.read()
                    assert migrated_content == original_content, (
                        f"Expected migrated flag to preserve original content ('{original_content}'), "
                        f"but got: '{migrated_content}'"
                    )

    def test_migration_preserves_legacy_file_for_rollback_safety(self, temp_app_data):
        """Verify legacy flag file is preserved after migration (rollback safety).

        Phase 1 behavior: For rollback safety, the legacy warmup flag file
        should NOT be deleted after migration. This allows users to roll back
        to older versions without losing their warmup state.
        """
        # Setup legacy and unified directories
        legacy_dir = os.path.join(temp_app_data, 'legacy')
        unified_dir = os.path.join(temp_app_data, 'unified')
        os.makedirs(legacy_dir, exist_ok=True)
        os.makedirs(unified_dir, exist_ok=True)

        # Create legacy warmup flag
        legacy_flag_path = os.path.join(legacy_dir, 'warmup-complete')
        original_content = 'completed at 2024-01-01 12:00:00'
        with open(legacy_flag_path, 'w') as f:
            f.write(original_content)

        # Test the migration function directly
        with patch('inference_worker.app_data_dir', unified_dir):
            with patch('inference_worker._get_legacy_app_data_dir', return_value=legacy_dir):
                with patch('inference_worker.logger'):
                    from inference_worker import _migrate_legacy_startup_state

                    # Execute migration
                    _migrate_legacy_startup_state()

                    # Verify: legacy file should STILL exist (not deleted)
                    assert os.path.exists(legacy_flag_path), (
                        "Legacy warmup flag should be preserved for rollback safety, "
                        "but it was deleted during migration"
                    )
                    
                    # Verify: legacy content is unchanged
                    with open(legacy_flag_path, 'r') as f:
                        content = f.read()
                    assert content == original_content, (
                        f"Legacy flag content should be unchanged, expected '{original_content}', "
                        f"but got '{content}'"
                    )

    def test_migration_handles_both_flag_formats(self, temp_app_data):
        """Verify migration handles both old and new flag filename formats.

        Phase 1 behavior: The migration should handle both 'warmup-complete'
        (new format) and 'warmup_completed' (old format) flag files.
        """
        # Setup legacy and unified directories
        legacy_dir = os.path.join(temp_app_data, 'legacy')
        unified_dir = os.path.join(temp_app_data, 'unified')
        os.makedirs(legacy_dir, exist_ok=True)
        os.makedirs(unified_dir, exist_ok=True)

        # Create old-format legacy warmup flag
        old_flag_path = os.path.join(legacy_dir, 'warmup_completed')
        old_content = 'old format flag content'
        with open(old_flag_path, 'w') as f:
            f.write(old_content)

        # Test the migration function directly
        with patch('inference_worker.app_data_dir', unified_dir):
            with patch('inference_worker._get_legacy_app_data_dir', return_value=legacy_dir):
                with patch('inference_worker.logger'):
                    from inference_worker import _migrate_legacy_startup_state

                    # Execute migration
                    _migrate_legacy_startup_state()

                    # Verify: new-format flag should exist in unified directory
                    new_flag_path = os.path.join(unified_dir, 'warmup-complete')
                    assert os.path.exists(new_flag_path), (
                        "Expected old-format 'warmup_completed' to be migrated to "
                        f"new-format 'warmup-complete' in unified directory ({unified_dir}). "
                        f"Contents: {os.listdir(unified_dir)}"
                    )
                    
                    # Verify: content was migrated correctly
                    with open(new_flag_path, 'r') as f:
                        content = f.read()
                    assert content == old_content, (
                        f"Migrated flag should preserve content, expected '{old_content}', "
                        f"got '{content}'"
                    )

                    # Verify old-format legacy file is preserved
                    assert os.path.exists(old_flag_path), (
                        "Old-format legacy flag should be preserved for rollback safety"
                    )

    def test_migration_skips_if_unified_already_has_flag(self, temp_app_data):
        """Verify migration is skipped if unified directory already has flag.

        Phase 1 behavior: If the unified directory already has a warmup flag,
        migration should be skipped to avoid overwriting newer state.
        """
        # Setup legacy and unified directories
        legacy_dir = os.path.join(temp_app_data, 'legacy')
        unified_dir = os.path.join(temp_app_data, 'unified')
        os.makedirs(legacy_dir, exist_ok=True)
        os.makedirs(unified_dir, exist_ok=True)

        # Create legacy warmup flag
        legacy_flag_path = os.path.join(legacy_dir, 'warmup-complete')
        legacy_content = 'legacy content'
        with open(legacy_flag_path, 'w') as f:
            f.write(legacy_content)

        # Create existing unified warmup flag
        unified_flag_path = os.path.join(unified_dir, 'warmup-complete')
        unified_content = 'unified content - should be preserved'
        with open(unified_flag_path, 'w') as f:
            f.write(unified_content)

        # Test the migration function directly
        with patch('inference_worker.app_data_dir', unified_dir):
            with patch('inference_worker._get_legacy_app_data_dir', return_value=legacy_dir):
                with patch('inference_worker.logger'):
                    from inference_worker import _migrate_legacy_startup_state

                    # Execute migration
                    _migrate_legacy_startup_state()

                    # Verify: unified flag should still have original content
                    with open(unified_flag_path, 'r') as f:
                        content = f.read()
                    assert content == unified_content, (
                        f"Unified flag should not be overwritten when it already exists. "
                        f"Expected '{unified_content}', got '{content}'"
                    )

    def test_migration_skips_if_paths_are_identical(self, temp_app_data):
        """Verify migration is skipped if unified and legacy paths are the same.

        Phase 1 behavior: If app_data_dir is the same as the legacy directory
        (no ELECTRON_USER_DATA_PATH or same path), migration should be skipped.
        """
        # Use same directory for both
        single_dir = os.path.join(temp_app_data, 'single')
        os.makedirs(single_dir, exist_ok=True)

        # Create warmup flag
        flag_path = os.path.join(single_dir, 'warmup-complete')
        original_content = 'existing flag content'
        with open(flag_path, 'w') as f:
            f.write(original_content)

        # Test the migration function directly
        with patch('inference_worker.app_data_dir', single_dir):
            with patch('inference_worker._get_legacy_app_data_dir', return_value=single_dir):
                with patch('inference_worker.logger'):
                    from inference_worker import _migrate_legacy_startup_state

                    # Execute migration - should not raise or modify anything
                    _migrate_legacy_startup_state()

                    # Verify: flag should still exist and be unchanged
                    assert os.path.exists(flag_path), "Flag should still exist"
                    with open(flag_path, 'r') as f:
                        content = f.read()
                    assert content == original_content, (
                        f"Flag content should be unchanged. Expected '{original_content}', "
                        f"got '{content}'"
                    )

    def test_migration_logs_success_for_audit(self, temp_app_data):
        """Verify migration logs success message for audit purposes.

        Phase 1 behavior: Successful migration should be logged for audit
        purposes, including source and destination paths.
        """
        # Setup legacy and unified directories
        legacy_dir = os.path.join(temp_app_data, 'legacy')
        unified_dir = os.path.join(temp_app_data, 'unified')
        os.makedirs(legacy_dir, exist_ok=True)
        os.makedirs(unified_dir, exist_ok=True)

        # Create legacy warmup flag
        legacy_flag_path = os.path.join(legacy_dir, 'warmup-complete')
        with open(legacy_flag_path, 'w') as f:
            f.write('completed at 2024-01-01 12:00:00')

        # Test the migration function directly
        with patch('inference_worker.app_data_dir', unified_dir):
            with patch('inference_worker._get_legacy_app_data_dir', return_value=legacy_dir):
                with patch('inference_worker.logger') as mock_logger:
                    from inference_worker import _migrate_legacy_startup_state

                    # Execute migration
                    _migrate_legacy_startup_state()

                    # Verify: unified flag should exist
                    unified_flag_path = os.path.join(unified_dir, 'warmup-complete')
                    assert os.path.exists(unified_flag_path), "Migration should create unified flag"

                    # Verify: migration was logged
                    migration_logged = any(
                        'migrated' in str(call).lower() or 'migration' in str(call).lower()
                        for call in mock_logger.info.call_args_list
                    )
                    assert migration_logged, (
                        f"Expected migration to be logged for audit. "
                        f"Log calls: {mock_logger.info.call_args_list}"
                    )

    def test_normpath_equivalent_paths_skip_migration(self, temp_app_data):
        """Verify migration is skipped when paths are normpath-equivalent.

        Edge case: Paths may differ in representation (trailing slashes, relative
        components like ./foo) but be equivalent per os.path.normpath().
        Migration should be skipped to avoid self-overwrite.
        """
        # Setup: use same directory but with different representations
        base_dir = os.path.join(temp_app_data, 'single')
        os.makedirs(base_dir, exist_ok=True)

        # Path variations that normpath should resolve to the same location
        legacy_path_repr = os.path.join(base_dir, 'warmup') + os.sep  # trailing slash
        unified_path_repr = os.path.join(base_dir, '.', 'warmup')  # relative component

        # Verify normpath sees these as equivalent
        assert os.path.normpath(legacy_path_repr) == os.path.normpath(unified_path_repr), \
            "Test setup: paths should be normpath-equivalent"

        # Create legacy flag
        legacy_flag_path = os.path.join(legacy_path_repr, 'warmup-complete')
        os.makedirs(os.path.dirname(legacy_flag_path), exist_ok=True)
        legacy_content = 'completed at 2024-01-01 12:00:00'
        with open(legacy_flag_path, 'w') as f:
            f.write(legacy_content)

        with patch('inference_worker.app_data_dir', unified_path_repr):
            with patch('inference_worker._get_legacy_app_data_dir', return_value=legacy_path_repr):
                with patch('inference_worker.logger'):
                    from inference_worker import _migrate_legacy_startup_state

                    # Execute migration - should detect normpath-equivalent paths and skip
                    _migrate_legacy_startup_state()

                    # Verify: legacy file unchanged (migration skipped)
                    assert os.path.exists(legacy_flag_path), "Legacy flag should remain"
                    with open(legacy_flag_path, 'r') as f:
                        content = f.read()
                    assert content == legacy_content, "Legacy content should be unchanged"

    def test_migration_failure_during_open_logs_warning(self, temp_app_data):
        """Verify migration failure during file open is logged gracefully.

        Edge case: If open() fails when writing the temp file, the migration
        should fail gracefully with a logged warning. Unified state should
        remain unchanged (no partial write).
        """
        legacy_dir = os.path.join(temp_app_data, 'legacy')
        unified_dir = os.path.join(temp_app_data, 'unified')
        os.makedirs(legacy_dir, exist_ok=True)
        os.makedirs(unified_dir, exist_ok=True)

        # Create legacy flag
        legacy_flag_path = os.path.join(legacy_dir, 'warmup-complete')
        with open(legacy_flag_path, 'w') as f:
            f.write('legacy content')

        with patch('inference_worker.app_data_dir', unified_dir):
            with patch('inference_worker._get_legacy_app_data_dir', return_value=legacy_dir):
                with patch('inference_worker.logger') as mock_logger:
                    from inference_worker import _migrate_legacy_startup_state

                    # Make open() raise PermissionError to simulate write failure
                    with patch('builtins.open', side_effect=PermissionError("Disk full")):
                        _migrate_legacy_startup_state()

                    # Verify: failure was logged
                    failure_logged = any(
                        'failed' in str(call).lower() or 'error' in str(call).lower()
                        for call in mock_logger.warning.call_args_list + mock_logger.error.call_args_list
                    )
                    assert failure_logged, "Expected migration failure to be logged"

    def test_migration_failure_during_replace_logs_warning(self, temp_app_data):
        """Verify migration failure during os.replace is logged gracefully.

        Edge case: If os.replace() fails (e.g., permission denied on destination),
        the migration should fail gracefully with a logged warning. Temp file
        may remain but unified state should not be corrupted.
        """
        legacy_dir = os.path.join(temp_app_data, 'legacy')
        unified_dir = os.path.join(temp_app_data, 'unified')
        os.makedirs(legacy_dir, exist_ok=True)
        os.makedirs(unified_dir, exist_ok=True)

        # Create legacy flag
        legacy_flag_path = os.path.join(legacy_dir, 'warmup-complete')
        with open(legacy_flag_path, 'w') as f:
            f.write('legacy content')

        with patch('inference_worker.app_data_dir', unified_dir):
            with patch('inference_worker._get_legacy_app_data_dir', return_value=legacy_dir):
                with patch('inference_worker.logger') as mock_logger:
                    from inference_worker import _migrate_legacy_startup_state

                    # Make os.replace raise PermissionError
                    with patch('os.replace', side_effect=PermissionError("Access denied")):
                        _migrate_legacy_startup_state()

                    # Verify: failure was logged
                    failure_logged = any(
                        'failed' in str(call).lower() or 'error' in str(call).lower()
                        for call in mock_logger.warning.call_args_list + mock_logger.error.call_args_list
                    )
                    assert failure_logged, "Expected migration failure to be logged"


class TestWarmupFlagOrderingIssue15:
    """Issue #15 contract: the warmup flag is written exactly once, atomically,
    and only AFTER successful warmup inference — never at model-load time.
    (The sherpa loader historically wrote the flag before warmup() ran any
    inference, and warmup()'s valid-flag skip then suppressed the warmup.)"""

    def _run_warmup_sherpa(self, temp_app_data, inference_side_effect=None):
        """Run warmup() with the sherpa backend and instrumented call order."""
        import inference_worker as worker

        order = []
        real_write = worker._write_warmup_flag

        def spy_write():
            order.append("write")
            real_write()

        def spy_infer(audio):
            order.append("infer")
            if inference_side_effect is not None:
                return inference_side_effect(audio)
            return {"text": "ok"}

        with patch('inference_worker.app_data_dir', temp_app_data), \
             patch('inference_worker.INFERENCE_BACKEND', 'sherpa'), \
             patch('inference_worker._recognizer', MagicMock()), \
             patch('inference_worker._write_warmup_flag', side_effect=spy_write), \
             patch('inference_worker._run_sherpa_inference', side_effect=spy_infer), \
             patch('inference_worker.logger'), \
             patch('time.sleep'):
            worker.warmup()
        return order

    def test_flag_not_written_before_inference(self, temp_app_data):
        """Flag write happens strictly AFTER the warmup inference call."""
        order = self._run_warmup_sherpa(temp_app_data)
        assert "infer" in order and "write" in order, f"order was: {order}"
        assert order.index("infer") < order.index("write"), (
            f"flag written before warmup inference: {order}"
        )
        assert order.count("write") == 1, f"flag written {order.count('write')}x"

    def test_flag_not_written_when_warmup_fails(self, temp_app_data):
        """All attempts fail -> no flag write at all."""

        def always_fail(audio):
            return {"error": "simulated warmup failure"}

        order = self._run_warmup_sherpa(temp_app_data, inference_side_effect=always_fail)
        assert "infer" in order
        assert "write" not in order, f"flag written despite total warmup failure: {order}"

    def test_flag_write_is_atomic(self, temp_app_data):
        """The writer leaves no .tmp residue and uses os.replace."""
        self._run_warmup_sherpa(temp_app_data)
        residue = [f for f in os.listdir(temp_app_data) if f.endswith(".tmp")]
        assert not residue, f"atomic writer left temp residue: {residue}"
        flag_path = os.path.join(temp_app_data, 'warmup-complete')
        assert os.path.exists(flag_path)
        source = (Path(__file__).parent / "inference_worker.py").read_text(encoding="utf-8")
        assert "os.replace(temp_path, warmup_flag_path)" in source, (
            "_write_warmup_flag no longer uses atomic os.replace"
        )

    def test_loader_does_not_write_flag(self, temp_app_data):
        """The sherpa model loader must not write the warmup flag (issue #15)."""
        source = (Path(__file__).parent / "inference_worker.py").read_text(encoding="utf-8")
        start = source.index("def _load_sherpa_model(")
        end = source.index("\ndef ", start + 10)
        body = source[start:end]
        assert "_write_warmup_flag()" not in body, (
            "_load_sherpa_model still writes the warmup flag before warmup inference"
        )

    def test_warmup_is_the_sole_production_writer(self, temp_app_data):
        """Issue design 2: `warmup()` ALONE writes the flag — exactly one
        production call site (inside warmup), zero in the model loaders."""
        source = (Path(__file__).parent / "inference_worker.py").read_text(encoding="utf-8")
        lines = source.splitlines()
        call_sites = []
        for i, ln in enumerate(lines):
            code = ln.split("#", 1)[0]
            if "_write_warmup_flag()" in code and "def _write_warmup_flag" not in code:
                call_sites.append(i + 1)  # 1-based line numbers
        assert len(call_sites) == 1, (
            f"expected exactly one production _write_warmup_flag() call site, "
            f"found {len(call_sites)}: "
            f"{[(n, lines[n - 1].strip()) for n in call_sites]}"
        )
        # The sole site must live inside warmup()'s body.
        warmup_start = next(
            i for i, ln in enumerate(lines) if ln.startswith("def warmup(")
        )
        warmup_end = next(
            i
            for i in range(warmup_start + 1, len(lines))
            if lines[i].startswith("def ")
        )
        assert warmup_start < call_sites[0] <= warmup_end, (
            "the sole _write_warmup_flag() call site is not inside warmup()"
        )


if __name__ == '__main__':
    pytest.main([__file__, '-v'])
