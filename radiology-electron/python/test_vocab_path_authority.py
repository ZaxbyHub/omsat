"""Vocabulary path authority, clock-truth, and integrity contracts (issue #40).

In-repo regression family mirroring the trace's frozen checks C1, C2, C5-C12
plus the plan-critic-demanded pins (session continuity, throttle/latency
backward-wall mirrors, uptime monotonic, hf_home guard). All tests real-import
``inference_worker``; no model bundle is needed (drives fail fast after the
session gate, the same seam the frozen checks use).
"""

import ast
import os
import time
from pathlib import Path

import pytest

import inference_worker as iw


@pytest.fixture(autouse=True)
def _vocab_env(tmp_path, monkeypatch):
    monkeypatch.setenv("ELECTRON_USER_DATA_PATH", str(tmp_path))
    iw.invalidate_vocab_cache()
    iw._user_vocab_path = None
    yield
    iw.invalidate_vocab_cache()
    iw._user_vocab_path = None
    iw._last_transcription_activity = None
    iw._last_transcription_activity_mono = None
    iw._last_transcript = ""
    iw._last_audio_tail = None


# ── F-084: ELECTRON_USER_DATA_PATH is the vocabulary authority ────────────────

def test_user_vocab_from_electron_user_data_path_wins(tmp_path, monkeypatch):
    # app_data_dir is resolved from ELECTRON_USER_DATA_PATH at import; patch
    # the module global the production code actually reads.
    monkeypatch.setattr(iw, "app_data_dir", str(tmp_path))
    vocab_file = tmp_path / "user_vocab.json"
    vocab_file.write_text(
        '{"version": "1.0", "corrections": {"cadiac": "cardiac"}}', encoding="utf-8"
    )
    resolved = iw.get_user_vocab_path()
    assert resolved.resolve() == vocab_file.resolve()
    vocab = iw.load_user_vocab()
    assert vocab == {"cadiac": "cardiac"}
    # End-to-end: the correction main wrote is APPLIED by the worker.
    out = iw.apply_user_vocab("The patient has cadiac issues.", vocab)
    assert out == "The patient has cardiac issues."


def test_invalidate_vocab_cache_clears_sticky_resolved_path(tmp_path, monkeypatch):
    old_dir = tmp_path / "old-location"
    monkeypatch.setattr(iw, "app_data_dir", str(old_dir))
    old_dir.mkdir()
    (old_dir / "user_vocab.json").write_text('{"corrections": {"a": "b"}}', encoding="utf-8")
    monkeypatch.setenv("ELECTRON_USER_DATA_PATH", str(old_dir))
    assert iw.load_user_vocab() == {"a": "b"}
    # Move the authority: after invalidation the path must re-resolve.
    # (Production reads the import-resolved app_data_dir global; patching it
    # simulates the re-exported ELECTRON_USER_DATA_PATH.)
    new_dir = tmp_path / "new-location"
    new_dir.mkdir()
    monkeypatch.setattr(iw, "app_data_dir", str(new_dir))
    iw.invalidate_vocab_cache()
    assert iw.get_user_vocab_path().parent.resolve() == new_dir.resolve()


def test_electron_user_data_path_missing_falls_back_to_legacy_chain(
    tmp_path, monkeypatch
):
    # When the authority file is MISSING, resolution falls through to the
    # legacy chain. Production reads the import-resolved app_data_dir global,
    # so patch it to an empty dir; APPDATA is patched too so the legacy
    # chain's first candidate is deterministic inside tmp_path.
    empty_dir = tmp_path / "empty-userdata"
    empty_dir.mkdir()
    fake_appdata = tmp_path / "appdata"
    fake_appdata.mkdir()
    legacy_file = fake_appdata / "radiology-electron" / "user_vocab.json"
    monkeypatch.setattr(iw, "app_data_dir", str(empty_dir))
    # APPDATA is honored by the legacy chain on BOTH platforms (the code reads
    # the env var directly), so the expectation below is platform-neutral.
    # NOTE: never monkeypatch os.name here — pathlib.Path dispatches on it at
    # instantiation, and WindowsPath on the ubuntu CI leg raises
    # NotImplementedError (pytest INTERNALERROR, PR #56 CI round 2).
    monkeypatch.setenv("APPDATA", str(fake_appdata))
    # (a) No file anywhere: the default resolution is the AUTHORITY dir —
    # exactly where main will write the file.
    assert iw.get_user_vocab_path() == empty_dir / "user_vocab.json"
    # (b) Only the legacy candidate exists: it is read (back-compat).
    legacy_file.parent.mkdir(parents=True)
    legacy_file.write_text('{"corrections": {"a": "b"}}', encoding="utf-8")
    iw.invalidate_vocab_cache()
    assert iw.get_user_vocab_path() == legacy_file.resolve()
    # (c) Both exist: the authority candidate wins (F-084 precedence).
    authority_file = empty_dir / "user_vocab.json"
    authority_file.write_text('{"corrections": {"c": "d"}}', encoding="utf-8")
    iw.invalidate_vocab_cache()
    assert iw.get_user_vocab_path() == authority_file.resolve()


# ── F-091: exact-case abbreviation lookup wins ────────────────────────────────

def test_pt_expands_to_patient_lowercase_and_PT_to_prothrombin():
    abbrevs = iw.load_abbreviations()
    assert iw.expand_abbreviations("the pt was here", abbrevs) == "the patient was here"
    assert iw.expand_abbreviations("PT was elevated", abbrevs) == (
        "prothrombin time was elevated"
    )


def test_mixed_case_uses_longer_expansion_fallback():
    # Check-mandated policy (trace C2d): a case variant with no exact key
    # falls back to the upper map, which keeps the LONGER expansion on
    # collisions ("prothrombin time" beats "patient").
    abbrevs = {"pt": "patient", "PT": "prothrombin time"}
    assert iw.expand_abbreviations("Pt noted", abbrevs) == "prothrombin time noted"


# ── F-035 / F-039: session gate ───────────────────────────────────────────────

def _drive_gate_once(iw, tmp_path, monkeypatch):
    missing = str(tmp_path / "missing-audio.wav")
    monkeypatch.setattr(iw, "SHERPA_MODEL_DIR", tmp_path / "no-sherpa")
    monkeypatch.setattr(iw, "MODEL_DIR", tmp_path / "no-ov")
    return iw.transcribe(audio_path=missing)


def test_session_boundary_resets_transcript_state(tmp_path, monkeypatch):
    monkeypatch.setattr(iw, "_last_transcript", "PRIOR SESSION TAIL WORDS")
    monkeypatch.setattr(iw, "_last_audio_tail", iw.np.zeros(8, dtype="float32"))
    monkeypatch.setattr(iw, "_last_transcription_activity", time.time() - 3600.0)
    resp = _drive_gate_once(iw, tmp_path, monkeypatch)
    assert resp.get("code") == "MODEL_LOAD_FAILED"
    assert iw._last_audio_tail is None
    assert iw._last_transcript == ""


def test_same_session_preserves_state(tmp_path, monkeypatch):
    monkeypatch.setattr(iw, "_last_audio_tail", iw.np.zeros(4, dtype="float32"))
    monkeypatch.setattr(iw, "_last_transcription_activity", time.time())
    monkeypatch.setattr(iw, "_last_transcription_activity_mono", time.monotonic())
    _drive_gate_once(iw, tmp_path, monkeypatch)
    assert iw._last_audio_tail is not None


def test_backward_clock_still_resets_session(monkeypatch):
    clock = {"wall": 5010.0, "mono": 5010.0}
    monkeypatch.setattr(time, "time", lambda: clock["wall"])
    monkeypatch.setattr(time, "monotonic", lambda: clock["mono"])
    monkeypatch.setattr(time, "perf_counter", lambda: clock["mono"])
    iw._last_transcription_activity = 5000.0
    iw._last_transcription_activity_mono = None
    clock["wall"] = 5010.0
    clock["mono"] = 5010.0
    assert iw._is_new_transcription_session() is True
    iw._last_transcription_activity = 5000.0
    clock["wall"] = 4990.0
    clock["mono"] = 5010.0
    assert iw._is_new_transcription_session() is True
    iw._last_transcription_activity = None
    iw._last_transcription_activity_mono = None


def test_session_continuity_without_reseeding(monkeypatch):
    # Plan-critic blocker 1 pin: two consecutive unseeded calls — the first
    # starts a session, the second is the SAME session. Guards against
    # call-site clock gaming that would reset state on every request. The
    # monotonic clock is FIXED (not reseeded between calls) so the same-session
    # property is what makes the second call False; a real-clock version of
    # this test would flake on a >2s stall between the two statements.
    real_mono = time.monotonic
    monkeypatch.setattr(time, "monotonic", lambda: 7000.0)
    monkeypatch.setattr(time, "perf_counter", lambda: 7000.0)
    iw._last_transcription_activity = None
    iw._last_transcription_activity_mono = None
    try:
        assert iw._is_new_transcription_session() is True
        assert iw._is_new_transcription_session() is False
    finally:
        monkeypatch.setattr(time, "monotonic", real_mono)
        iw._last_transcription_activity = None
        iw._last_transcription_activity_mono = None


def test_monotonic_gap_opens_new_session(monkeypatch):
    clock = {"wall": 9000.0, "mono": 9000.0}
    monkeypatch.setattr(time, "time", lambda: clock["wall"])
    monkeypatch.setattr(time, "monotonic", lambda: clock["mono"])
    iw._is_new_transcription_session()
    clock["wall"] = 9001.0
    clock["mono"] = 9003.5  # > gap on the monotonic clock alone
    assert iw._is_new_transcription_session() is True
    iw._last_transcription_activity = None
    iw._last_transcription_activity_mono = None


# ── F-039: throttle and latency clocks ────────────────────────────────────────

def test_throttle_survives_backward_wall(monkeypatch):
    clock = {"wall": 1000.0, "mono": 1000.0}
    monkeypatch.setattr(time, "time", lambda: clock["wall"])
    monkeypatch.setattr(time, "monotonic", lambda: clock["mono"])
    monkeypatch.setattr(time, "perf_counter", lambda: clock["mono"])
    emits = []
    monkeypatch.setattr(iw, "_emit_metrics_event", lambda trig: emits.append(trig))
    iw._last_metrics_emit = None
    iw._maybe_emit_metrics("t-first")
    assert len(emits) == 1
    iw._last_metrics_emit = 1000.0
    clock["wall"] = 995.0
    clock["mono"] = 1040.0
    iw._maybe_emit_metrics("t-backward")
    assert len(emits) == 2
    iw._last_metrics_emit = None


def test_request_latency_survives_backward_wall(tmp_path, monkeypatch):
    real_time = time.time
    flip = {"stepped": False}

    def fake_wall():
        return 995.0 if flip["stepped"] else 1000.0

    def fake_load_model():
        flip["stepped"] = True
        return None

    monkeypatch.setattr(time, "time", fake_wall)
    monkeypatch.setattr(iw, "load_model", fake_load_model)
    monkeypatch.setattr(iw, "_model", object())
    monkeypatch.setattr(iw, "_tokenizer", object())
    monkeypatch.setattr(iw, "_recognizer", object())
    monkeypatch.setattr(iw.RequestTracer, "_last_requests", [])
    try:
        resp = iw.transcribe(audio_path=str(tmp_path / "missing.wav"))
        rec = iw.RequestTracer._last_requests[-1]
        assert resp.get("code") == "AUDIO_LOAD_FAILED"
        assert rec.get("success") is False
        assert isinstance(rec.get("latency_ms"), int) and rec["latency_ms"] >= 0
    finally:
        monkeypatch.setattr(time, "time", real_time)


def test_uptime_survives_backward_wall(monkeypatch):
    # Converted non-frozen clock site (class-eradication pin): status uptime
    # reads the monotonic pair, so a backward wall step cannot fake negative
    # or frozen uptime.
    real_time = time.time
    monkeypatch.setattr(time, "time", lambda: 100.0)
    monkeypatch.setattr(iw, "_worker_start_time", time.monotonic() - 500.0)
    try:
        resp = iw.handle_status_request()
        assert isinstance(resp.get("uptime_seconds"), int) and resp["uptime_seconds"] >= 495
    finally:
        monkeypatch.setattr(time, "time", real_time)
        iw._worker_start_time = None


# ── F-082: worker-side cap ────────────────────────────────────────────────────

def test_term_cap_80_enforced_worker_side():
    assert iw.MAX_TERM_LENGTH == 80
    over81 = "a" * 81
    text81 = "x " + over81
    assert iw.apply_user_vocab(text81, {over81: "REPLACED"}) == text81
    exactly80 = "b" * 80
    assert "REPLACED" in iw.apply_user_vocab("x " + exactly80, {exactly80: "REPLACED"})


# ── F-097: retention ──────────────────────────────────────────────────────────

def test_retention_keeps_backup_count_minus_one(tmp_path, monkeypatch):
    logdir = tmp_path
    monkeypatch.setattr(iw.LogRotator, "_log_file_path", logdir / "worker.log")
    for i in range(1, 7):
        f = logdir / ("worker.20260101_00000%d.log" % i)
        f.write_text("x", encoding="utf-8")
        os.utime(f, (1000 + i, 1000 + i))
    backups = iw.LogRotator._get_backup_files()
    assert len(backups) == 6
    iw.LogRotator._rotate_old_backups(backups)
    remaining = sorted(logdir.glob("worker.*.log"))
    assert len(remaining) == iw.LogRotator._backup_count - 1
    assert "worker.20260101_000006.log" in [p.name for p in remaining]


# ── F-085: cache key ──────────────────────────────────────────────────────────

def test_vocab_cache_invalidates_on_size_change(tmp_path, monkeypatch):
    monkeypatch.setattr(iw, "app_data_dir", str(tmp_path))
    vocab_file = tmp_path / "user_vocab.json"
    vocab_file.write_text('{"corrections": {"a": "b"}}', encoding="utf-8")
    iw.invalidate_vocab_cache()
    assert iw.load_user_vocab() == {"a": "b"}
    st = vocab_file.stat()
    new_bytes = '{"corrections": {"a": "c", "longer": "content"}}'
    vocab_file.write_text(new_bytes, encoding="utf-8")
    os.utime(vocab_file, (st.st_mtime, st.st_mtime))  # SAME mtime, new size
    assert iw.load_user_vocab() == {"a": "c", "longer": "content"}


# ── F-040: tracker boundary ───────────────────────────────────────────────────

def test_error_tracker_stats_expose_no_message_bodies():
    distinctive = "PHRASE" + "x" * 400
    iw.ErrorTracker.reset()
    try:
        iw.ErrorTracker.record_error("AUDIO", distinctive, code="AUDIO_LOAD_FAILED")
        stats = iw.ErrorTracker.get_stats()
        assert "recent_errors" not in stats
        assert stats["recent_errors_count"] == 1
        assert stats["errors_by_type"] == {"AUDIO": 1}
        assert stats["total_errors"] == 1
    finally:
        iw.ErrorTracker.reset()


# ── F-033: cleanup single-owner ───────────────────────────────────────────────

def test_cleanup_not_self_registered_as_hook():
    source = Path(iw.__file__).read_text(encoding="utf-8")
    tree = ast.parse(source)
    self_registered = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call) or not isinstance(node.func, ast.Attribute):
            continue
        if node.func.attr != "register_hook" or not node.args:
            continue
        arg = node.args[0]
        if isinstance(arg, ast.Name) and arg.id == "_cleanup_on_exit":
            self_registered.append(node.lineno)
    assert self_registered == []
    # atexit coverage still exists in main()
    assert "atexit.register(_cleanup_on_exit)" in source


def test_cleanup_reentrancy_guard_runs_once(monkeypatch):
    calls = {"n": 0}
    real_exec = iw.CleanupManager.execute_hooks
    monkeypatch.setattr(
        iw.CleanupManager, "execute_hooks", classmethod(lambda cls: calls.__setitem__("n", calls["n"] + 1))
    )
    iw._cleanup_completed = False
    try:
        iw._cleanup_on_exit()
        iw._cleanup_on_exit()
    finally:
        monkeypatch.setattr(iw.CleanupManager, "execute_hooks", classmethod(real_exec.__func__))
        iw._cleanup_completed = False
    assert calls["n"] == 1


# ── F-054: single OV-cache validation entry point ─────────────────────────────

def _drive_load_model_counting(iw, monkeypatch, scratch):
    hf_root = scratch / "hfroot"
    counts = {"setup": 0, "validate": 0, "corrupt": 0}
    compiled = []

    def counting(key, real):
        def wrapper(*a, **k):
            counts[key] += 1
            return real(*a, **k)
        return wrapper

    def fake_compile_model(model_dir, ov_config, start_time):
        compiled.append(dict(ov_config))
        iw._model = object()
        iw._tokenizer = object()

    monkeypatch.setattr(iw, "hf_home", str(hf_root))
    monkeypatch.setattr(iw, "INFERENCE_BACKEND", "openvino")
    monkeypatch.setattr(iw, "MODEL_DIR", scratch / "modeldir")
    monkeypatch.setattr(iw, "_mel_filter_bank", object())
    monkeypatch.setattr(iw, "_model", None)
    monkeypatch.setattr(iw, "_tokenizer", None)
    monkeypatch.setattr(iw, "validate_model_files", lambda md: None)
    monkeypatch.setattr(iw, "compile_model", fake_compile_model)
    monkeypatch.setattr(iw, "_setup_cache_directory", counting("setup", iw._setup_cache_directory))
    monkeypatch.setattr(
        iw, "validate_and_cleanup_ov_cache", counting("validate", iw.validate_and_cleanup_ov_cache)
    )
    monkeypatch.setattr(iw, "_has_corrupted_cache", counting("corrupt", iw._has_corrupted_cache))
    iw.load_model()
    return counts, compiled, hf_root


def test_ov_cache_single_validation_pass_per_load(tmp_path, monkeypatch):
    counts, compiled, hf_root = _drive_load_model_counting(iw, monkeypatch, tmp_path)
    assert counts["setup"] == 1
    assert counts["validate"] == 1
    # F-054 contract: exactly ONE corrupted-scan per load on this path —
    # "<= 1" would admit a regression that removes the scan entirely.
    assert counts["corrupt"] == 1
    assert len(compiled) == 1
    cache_dir = compiled[0].get("CACHE_DIR", "")
    assert cache_dir and str(Path(hf_root).resolve()) in str(Path(cache_dir).resolve())


def test_hf_home_invalid_skips_cache_setup(tmp_path, monkeypatch):
    # F-054 guard half (impl-review r1): with an INVALID hf_home the load
    # path must not touch the cache directory at all. Drive the REAL
    # load_model with its model boundary faked, counting cache-setup calls.
    monkeypatch.setattr(iw, "hf_home", None)
    assert iw._is_hf_home_valid() is False
    calls = {"setup": 0, "compiled": []}

    def counting_setup(*a, **k):
        calls["setup"] += 1
        return {}

    def fake_compile_model(model_dir, ov_config, start_time):
        calls["compiled"].append(dict(ov_config))
        iw._model = object()
        iw._tokenizer = object()

    monkeypatch.setattr(iw, "_setup_cache_directory", counting_setup)
    monkeypatch.setattr(iw, "INFERENCE_BACKEND", "openvino")
    monkeypatch.setattr(iw, "MODEL_DIR", tmp_path / "modeldir")
    monkeypatch.setattr(iw, "_mel_filter_bank", object())
    monkeypatch.setattr(iw, "_model", None)
    monkeypatch.setattr(iw, "_tokenizer", None)
    monkeypatch.setattr(iw, "validate_model_files", lambda md: None)
    monkeypatch.setattr(iw, "compile_model", fake_compile_model)
    iw.load_model()
    assert calls["setup"] == 0  # invalid hf_home -> NO cache setup at all
    assert calls["compiled"] == [{}]  # empty ov_config, no CACHE_DIR key


def test_abbreviation_collision_warns_on_load(tmp_path, monkeypatch, caplog):
    # PRR-029: the F-091 load-time collision detection warns naming both keys.
    abbrev_file = tmp_path / "abbreviations.json"
    abbrev_file.write_text(
        '{"pt": "patient", "PT": "prothrombin time", "ecg": "electrocardiogram"}',
        encoding="utf-8",
    )
    monkeypatch.setattr(iw, "ABBREV_PATH", abbrev_file)
    iw.invalidate_abbreviations_cache()
    import logging

    with caplog.at_level(logging.WARNING, logger="inference_worker"):
        abbrevs = iw.load_abbreviations()
    iw.invalidate_abbreviations_cache()
    assert abbrevs["pt"] == "patient"
    collision_lines = [
        r.message for r in caplog.records if "case collision" in r.message
    ]
    assert collision_lines and "'pt'" in collision_lines[0] and "'PT'" in collision_lines[0]
