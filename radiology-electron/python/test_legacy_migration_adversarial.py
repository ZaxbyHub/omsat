"""Adversarial tests for Task 1.3 legacy startup-state migration.

These tests drive the REAL production migration
(inference_worker._migrate_legacy_startup_state, inference_worker.py:812-890)
against real directories under pytest's tmp_path:

- production reads the legacy location via
  inference_worker._get_legacy_app_data_dir(), which resolves to
  os.environ["APPDATA"] / "radiology-electron" — each test points APPDATA at
  a tmp_path-based directory via monkeypatch.setenv;
- the unified (Electron-provided) location is the module global
  inference_worker.app_data_dir — each test points it at a tmp_path-based
  directory via monkeypatch.setattr.

Adversarial scenarios:
1. Missing legacy directory (no-op, nothing created)
2. Missing or empty warmup flag file
3. Corrupted (non-UTF-8) legacy flag content
4. Permission denied when reading the legacy flag (non-fatal, continues)
5. Unrelated extra files in the legacy directory are ignored
6. Rollback safety: the legacy file is preserved after migration
7. Idempotency: a second migration never overwrites the unified flag
8. Legacy flag-name migration ("warmup_completed" -> "warmup-complete")
9. No-op when app_data_dir IS the legacy location
"""

import builtins
import os
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

import inference_worker


@pytest.fixture
def migration_env(tmp_path, monkeypatch):
    """Isolated legacy + unified directories wired into the real migration.

    APPDATA points at <tmp>/legacy_appdata so the production
    _get_legacy_app_data_dir() resolves to <tmp>/legacy_appdata/radiology-
    electron, and inference_worker.app_data_dir points at <tmp>/unified.
    """
    legacy_base = tmp_path / "legacy_appdata"
    legacy_dir = legacy_base / "radiology-electron"
    unified_dir = tmp_path / "unified"
    legacy_dir.mkdir(parents=True)
    unified_dir.mkdir()
    monkeypatch.setenv("APPDATA", str(legacy_base))
    monkeypatch.setattr(inference_worker, "app_data_dir", str(unified_dir))
    return SimpleNamespace(
        legacy_base=legacy_base, legacy_dir=legacy_dir, unified_dir=unified_dir
    )


@pytest.fixture
def migration_logger(monkeypatch):
    """Capture production log calls emitted by the migration."""
    mock = MagicMock()
    monkeypatch.setattr(inference_worker, "logger", mock)
    return mock


class TestMissingLegacyDirectory:
    """Case 1: legacy directory does not exist."""

    def test_no_crash_and_nothing_created(self, migration_env, migration_logger):
        import shutil

        shutil.rmtree(migration_env.legacy_dir)
        assert not migration_env.legacy_dir.exists()

        inference_worker._migrate_legacy_startup_state()

        # The unified directory is untouched and the legacy directory is
        # not resurrected by the migration.
        assert os.listdir(migration_env.unified_dir) == []
        assert not migration_env.legacy_dir.exists()

    def test_missing_legacy_base_is_noop(self, tmp_path, monkeypatch):
        """Even the APPDATA base itself may be absent: same no-op."""
        absent_base = tmp_path / "nowhere"
        unified_dir = tmp_path / "unified"
        unified_dir.mkdir()
        monkeypatch.setenv("APPDATA", str(absent_base))
        monkeypatch.setattr(inference_worker, "app_data_dir", str(unified_dir))

        inference_worker._migrate_legacy_startup_state()

        assert os.listdir(unified_dir) == []


class TestMissingOrEmptyWarmupFlag:
    """Case 2: the legacy flag file is missing or empty."""

    def test_empty_flag_migrated_as_is(self, migration_env):
        legacy_flag = migration_env.legacy_dir / "warmup-complete"
        legacy_flag.write_text("")
        assert legacy_flag.stat().st_size == 0

        inference_worker._migrate_legacy_startup_state()

        migrated = migration_env.unified_dir / "warmup-complete"
        assert migrated.exists()
        assert migrated.stat().st_size == 0

    def test_missing_flag_migrates_nothing(self, migration_env):
        """Legacy directory exists but contains no flag files."""
        (migration_env.legacy_dir / "notes.txt").write_text("not a flag")

        inference_worker._migrate_legacy_startup_state()

        assert os.listdir(migration_env.unified_dir) == []


class TestCorruptedLegacyFlagContent:
    """Case 3: the legacy flag contains corrupted/binary data.

    Production reads the flag in text mode with encoding='utf-8', so
    non-UTF-8 bytes raise UnicodeDecodeError inside the per-flag try block:
    the failure is logged as a warning, nothing is migrated, and the run is
    non-fatal.
    """

    def test_non_utf8_content_skipped_with_warning(self, migration_env, migration_logger):
        corrupted = b"\x00\x01\x02\xff\xfe\xfd"
        legacy_flag = migration_env.legacy_dir / "warmup-complete"
        legacy_flag.write_bytes(corrupted)

        inference_worker._migrate_legacy_startup_state()

        assert not (migration_env.unified_dir / "warmup-complete").exists()
        assert legacy_flag.read_bytes() == corrupted
        assert migration_logger.warning.called

    def test_valid_unicode_content_round_trips(self, migration_env):
        content = "warmup ✓ terminé — 完成"
        legacy_flag = migration_env.legacy_dir / "warmup-complete"
        legacy_flag.write_text(content, encoding="utf-8")

        inference_worker._migrate_legacy_startup_state()

        assert (migration_env.unified_dir / "warmup-complete").read_text(
            encoding="utf-8"
        ) == content


class TestPermissionDeniedReadingLegacyFlag:
    """Case 4: permission denied while reading the legacy flag.

    builtins.open is selectively wrapped (only the blocked legacy flag
    raises PermissionError) so the real code path, real files, and real
    writes for the other flag are exercised.
    """

    def test_denied_flag_skipped_other_flag_still_migrates(
        self, migration_env, monkeypatch, migration_logger
    ):
        blocked = migration_env.legacy_dir / "warmup-complete"
        blocked.write_text("secret content")
        readable = migration_env.legacy_dir / "warmup_completed"
        readable.write_text("valid content")
        real_open = builtins.open
        blocked_posix = str(blocked)

        def denying_open(path, *args, **kwargs):
            if os.fspath(path) == blocked_posix:
                raise PermissionError(f"Permission denied: {path}")
            return real_open(path, *args, **kwargs)

        monkeypatch.setattr(builtins, "open", denying_open)

        inference_worker._migrate_legacy_startup_state()

        # The readable legacy flag still migrated to the new name.
        assert (migration_env.unified_dir / "warmup-complete").read_text() == (
            "valid content"
        )
        # The unreadable flag was never copied.
        assert blocked.read_text() == "secret content"
        # The failure was logged, not raised.
        assert migration_logger.warning.called
        warning_messages = [
            str(call.args[0]) for call in migration_logger.warning.call_args_list
        ]
        assert any("warmup-complete" in m for m in warning_messages)


class TestUnrelatedFilesInLegacyDirectory:
    """Case 5: only the known warmup flags migrate; nothing else moves."""

    def test_unrelated_files_and_subdirectories_ignored(self, migration_env):
        legacy = migration_env.legacy_dir
        (legacy / "warmup-complete").write_text("warmup done")
        unrelated_files = [
            "user_vocab.json",
            "settings.ini",
            "cache.db",
            "random_file.txt",
            "important_data.bin",
            "config.xml",
        ]
        for filename in unrelated_files:
            (legacy / filename).write_text(f"content of {filename}")
        subdir = legacy / "subdir"
        subdir.mkdir()
        (subdir / "nested.txt").write_text("nested content")

        inference_worker._migrate_legacy_startup_state()

        unified_names = set(os.listdir(migration_env.unified_dir))
        assert unified_names == {"warmup-complete"}
        for filename in unrelated_files:
            assert (legacy / filename).exists()


class TestRollbackSafety:
    """Case 6: the legacy flag is intentionally preserved after migration."""

    def test_legacy_file_preserved_with_content_intact(self, migration_env, migration_logger):
        legacy_flag = migration_env.legacy_dir / "warmup-complete"
        legacy_flag.write_text("warmup completed successfully")

        inference_worker._migrate_legacy_startup_state()

        assert legacy_flag.exists()
        assert legacy_flag.read_text() == "warmup completed successfully"
        assert (migration_env.unified_dir / "warmup-complete").read_text() == (
            "warmup completed successfully"
        )
        assert any(
            "rollback-safe" in str(call.args[0])
            for call in migration_logger.info.call_args_list
        )

    def test_no_temp_files_left_behind(self, migration_env):
        (migration_env.legacy_dir / "warmup-complete").write_text("done")

        inference_worker._migrate_legacy_startup_state()

        leftovers = [p.name for p in migration_env.unified_dir.iterdir() if p.suffix == ".tmp"]
        assert leftovers == []


class TestIdempotency:
    """Case 7: running migration twice never overwrites the unified flag."""

    def test_second_run_does_not_overwrite(self, migration_env):
        legacy_flag = migration_env.legacy_dir / "warmup-complete"
        legacy_flag.write_text("warmup state")

        inference_worker._migrate_legacy_startup_state()
        unified_flag = migration_env.unified_dir / "warmup-complete"
        assert unified_flag.exists()

        unified_flag.write_text("modified state")
        inference_worker._migrate_legacy_startup_state()

        assert unified_flag.read_text() == "modified state"


class TestLegacyFlagNameMigration:
    """Case 8: the old flag name migrates to the new name."""

    def test_warmup_completed_renamed_to_warmup_complete(self, migration_env, migration_logger):
        (migration_env.legacy_dir / "warmup_completed").write_text("old format flag")

        inference_worker._migrate_legacy_startup_state()

        assert (migration_env.unified_dir / "warmup-complete").read_text() == (
            "old format flag"
        )
        # The old-name file stays in the legacy location (rollback safety).
        assert (migration_env.legacy_dir / "warmup_completed").read_text() == (
            "old format flag"
        )
        assert not (migration_env.unified_dir / "warmup_completed").exists()

    def test_new_format_wins_when_both_exist(self, migration_env):
        """Both legacy names present: 'warmup-complete' migrates first, and
        'warmup_completed' is then skipped because the target exists."""
        legacy = migration_env.legacy_dir
        (legacy / "warmup-complete").write_text("new format flag")
        (legacy / "warmup_completed").write_text("old format flag")

        inference_worker._migrate_legacy_startup_state()

        assert (migration_env.unified_dir / "warmup-complete").read_text() == (
            "new format flag"
        )


class TestSameLocationNoop:
    """Case 9: unified path IS the legacy path -> nothing to migrate."""

    def test_same_dir_is_noop_even_with_flags_present(
        self, tmp_path, monkeypatch, migration_logger
    ):
        legacy_base = tmp_path / "legacy_appdata"
        legacy_dir = legacy_base / "radiology-electron"
        legacy_dir.mkdir(parents=True)
        (legacy_dir / "warmup-complete").write_text("already here")
        unified_dir = tmp_path / "unified"
        unified_dir.mkdir()

        monkeypatch.setenv("APPDATA", str(legacy_base))
        monkeypatch.setattr(inference_worker, "app_data_dir", str(legacy_dir))

        inference_worker._migrate_legacy_startup_state()

        # Early return: nothing written anywhere, no migration logs.
        assert os.listdir(unified_dir) == []
        assert (legacy_dir / "warmup-complete").read_text() == "already here"
        assert not migration_logger.info.called
