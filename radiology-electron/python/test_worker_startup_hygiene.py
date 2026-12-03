"""Worker startup hygiene regression tests (issue #38, Workstream K-1).

Pins, against the REAL production code:
1. test_no_tmp_debris_after_startup_sweep — the startup path
   (_ensure_temp_audio_base) sweeps the staged-write debris names; a kill
   between staged write and rename (F-045) leaves nothing durable.
2. test_startup_sweep_deletes_only_staged_names — the sweep is a fixed
   allowlist, not a *.tmp glob: a non-staged keep-me.tmp survives.
3. test_migration_is_idempotent_under_double_boot — double boot migrates
   once, preserves the legacy flag (rollback safety), leaves no .tmp.
4. test_migration_skips_legacy_resolution_when_unified_flag_exists — the
   F-047 outer idempotence guard returns before resolving the legacy dir.

In-suite pattern (monkeypatch of module globals, per
test_legacy_migration_adversarial.py): this file runs inside the shared
`pytest python/` interpreter where inference_worker is already imported.
"""

import os
import time
from pathlib import Path

import pytest

import inference_worker

STAGED_NAMES = (
    "warmup-complete.tmp",
    "user_vocab.json.tmp",
    "worker.pid.tmp",
)


def _seed(dir_path: Path, names, age_seconds: float = 3600.0) -> None:
    """Write files last modified age_seconds ago. The startup sweep spares a
    staged file younger than 60 s (a main-process save may be mid-rename, #71),
    so debris from a killed write is modelled as an hour old by default."""
    mtime = time.time() - age_seconds
    for name in names:
        path = dir_path / name
        path.write_text("stale debris from a killed write", encoding="utf-8")
        os.utime(path, (mtime, mtime))


def test_no_tmp_debris_after_startup_sweep(tmp_path, monkeypatch):
    app_data = tmp_path / "unified"
    app_data.mkdir()
    monkeypatch.setattr(inference_worker, "app_data_dir", str(app_data))
    _seed(app_data, STAGED_NAMES)

    base = inference_worker._ensure_temp_audio_base()

    assert base.is_dir(), "temp_audio base must still be created"
    assert base == app_data / "temp_audio"
    for name in STAGED_NAMES:
        assert not (app_data / name).exists(), f"staged debris {name} survived startup"


def test_startup_sweep_deletes_only_staged_names(tmp_path, monkeypatch):
    app_data = tmp_path / "unified"
    app_data.mkdir()
    monkeypatch.setattr(inference_worker, "app_data_dir", str(app_data))
    keep_files = ("user_vocab.json", "worker.pid", "warmup-complete", "keep-me.txt", "keep-me.tmp")
    _seed(app_data, STAGED_NAMES)
    _seed(app_data, keep_files)

    inference_worker._ensure_temp_audio_base()

    for name in STAGED_NAMES:
        assert not (app_data / name).exists(), f"staged debris {name} survived startup"
    for name in keep_files:
        # keep-me.tmp is the *.tmp-glob drift detector: a glob sweep would
        # delete it; the fixed allowlist must leave it in place.
        assert (app_data / name).exists(), f"non-staged file {name} was deleted by the sweep"


def test_migration_is_idempotent_under_double_boot(tmp_path, monkeypatch):
    legacy = tmp_path / "legacy-home" / "radiology-electron"
    legacy.mkdir(parents=True)
    unified = tmp_path / "unified"
    unified.mkdir()
    (legacy / "warmup_completed").write_text("migrated-payload", encoding="utf-8")
    monkeypatch.setattr(inference_worker, "app_data_dir", str(unified))
    monkeypatch.setattr(inference_worker, "_get_legacy_app_data_dir", lambda: str(legacy))

    inference_worker._migrate_legacy_startup_state()
    inference_worker._migrate_legacy_startup_state()  # second boot

    dest = unified / "warmup-complete"
    assert dest.is_file(), "unified warmup-complete flag missing after double boot"
    assert dest.read_text(encoding="utf-8") == "migrated-payload"
    assert (legacy / "warmup_completed").is_file(), "legacy flag must be preserved (rollback safety)"
    assert not (unified / "warmup-complete.tmp").exists(), "migration left a .tmp sibling behind"


def test_migration_skips_legacy_resolution_when_unified_flag_exists(tmp_path, monkeypatch):
    unified = tmp_path / "unified"
    unified.mkdir()
    (unified / "warmup-complete").write_text("already-warm", encoding="utf-8")
    monkeypatch.setattr(inference_worker, "app_data_dir", str(unified))

    def _legacy_resolver_must_not_run():
        raise AssertionError(
            "legacy resolver must not run when the unified flag already exists"
        )

    monkeypatch.setattr(
        inference_worker, "_get_legacy_app_data_dir", _legacy_resolver_must_not_run
    )
    # Must return early (F-047 idempotence guard) without touching the legacy
    # location at all.
    inference_worker._migrate_legacy_startup_state()


def test_staged_tmp_allowlists_are_in_sync_across_worker_and_main():
    """PRR-010: the TS STAGED_TMP_FILES and the Python _STALE_TMP_FILE_NAMES
    must stay identical - drift would silently lose the cross-side redundancy
    (each staged name is written by exactly one side, but BOTH sides sweep).
    Production-vs-production: the worker's live tuple is compared to the
    tuple parsed out of index.ts (review round 3: a test-local literal made
    the worker side drift-blind)."""
    import re

    index_ts = (
        Path(__file__).resolve().parents[1] / "src" / "main" / "index.ts"
    )
    text = index_ts.read_text(encoding="utf-8")
    block = re.search(
        r"const STAGED_TMP_FILES = \[(.*?)\] as const;", text, re.S
    )
    assert block, "STAGED_TMP_FILES block not found in index.ts"
    ts_names = tuple(sorted(re.findall(r'"([^"]+\.tmp)"', block.group(1))))
    worker_names = tuple(sorted(inference_worker._STALE_TMP_FILE_NAMES))
    assert worker_names == ts_names, (
        f"allowlist drift: index.ts {ts_names} != worker {worker_names}"
    )


def test_startup_sweep_with_nonexistent_app_data_dir(tmp_path, monkeypatch):
    """PRR-012 edge: sweeping when the app-data dir does not exist yet must
    not raise - missing staged names are skipped, temp_audio is still created
    (parents=True)."""
    app_data = tmp_path / "not-created-yet" / "unified"
    monkeypatch.setattr(inference_worker, "app_data_dir", str(app_data))

    base = inference_worker._ensure_temp_audio_base()

    assert base.is_dir()
    assert base == app_data / "temp_audio"


def test_startup_sweep_skips_directory_at_staged_name(tmp_path, monkeypatch):
    """PRR-012 edge: a DIRECTORY planted at a staged name is skipped (the
    regular-file precheck keeps startup alive) and startup proceeds. This
    pins the directory-skip OUTCOME, which held before and after the PRR-006
    precheck (pre-fix via the OSError catch) - the precheck's discriminating
    delta is pinned by test_startup_sweep_retains_symlink_at_staged_name."""
    app_data = tmp_path / "unified"
    app_data.mkdir()
    monkeypatch.setattr(inference_worker, "app_data_dir", str(app_data))
    dir_at_name = app_data / "warmup-complete.tmp"
    dir_at_name.mkdir()
    (dir_at_name / "inside.txt").write_text("keep", encoding="utf-8")
    # Seed only the staged names the planted directory does NOT occupy.
    _seed(app_data, [n for n in STAGED_NAMES if n != "warmup-complete.tmp"])

    base = inference_worker._ensure_temp_audio_base()

    assert base.is_dir(), "startup must proceed past the planted directory"
    assert dir_at_name.is_dir(), "directory at a staged name must be skipped, not deleted"
    for name in STAGED_NAMES:
        if name == "warmup-complete.tmp":
            continue  # the planted directory occupies this name
        assert not (app_data / name).exists(), f"{name} should still be swept"


def test_startup_sweep_retains_reparse_point_at_staged_name(tmp_path, monkeypatch):
    """PRR-006 discriminator (review round 3): the regular-file precheck's real
    delta vs the old unconditional unlink(missing_ok=True) is that a reparse
    point planted at a staged name is now RETAINED (the sibling
    _sweep_temp_audio convention: never touch reparse points), where the old
    path removed it. Windows uses a directory junction via _winapi (unprivileged,
    and is_symlink() is False for it - the precheck skips it via is_file());
    POSIX uses os.symlink. Pre-fix behavior removed the link (probed: unlink on
    a junction succeeds, target intact); post-fix retains it - so the exists()
    assertion below discriminates."""
    import sys

    app_data = tmp_path / "unified"
    app_data.mkdir()
    monkeypatch.setattr(inference_worker, "app_data_dir", str(app_data))
    target_dir = tmp_path / "outside"
    target_dir.mkdir()
    link = app_data / "warmup-complete.tmp"
    if sys.platform == "win32":
        import _winapi

        _winapi.CreateJunction(str(target_dir), str(link))
    else:
        os.symlink(str(target_dir), str(link), target_is_directory=True)

    base = inference_worker._ensure_temp_audio_base()

    assert base.is_dir(), "startup must proceed past the planted reparse point"
    assert link.exists(), (
        "reparse point at a staged name must be retained by the precheck "
        "(the pre-fix sweep removed it - this assertion discriminates)"
    )
    assert target_dir.is_dir(), "the reparse point target must be untouched"
    for name in STAGED_NAMES:
        if name == "warmup-complete.tmp":
            continue  # occupied by the retained link
        assert not (app_data / name).exists(), f"{name} should still be swept"
