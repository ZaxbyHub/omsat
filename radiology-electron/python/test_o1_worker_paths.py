"""#71: one decode path, literal and complete user corrections, one vocabulary
file, a startup sweep that spares a save in progress, and legal app-data paths.
"""

import json
import os
import sys
import time
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).parent))

import inference_worker as w  # noqa: E402


def test_request_without_keep_range_is_rejected(monkeypatch):
    decoded = []
    monkeypatch.setattr(w, "_read_exact", lambda n: b"x" * n)
    monkeypatch.setattr(w, "preprocess_audio", lambda wav_bytes: decoded.append("pre") or np.zeros(10, dtype=np.float32))
    monkeypatch.setattr(w, "run_inference", lambda a: decoded.append("run") or {"text": "x"})
    monkeypatch.setattr(w, "_run_window_inference", lambda *a, **k: decoded.append("win") or {"text": "x"})
    for request in ({"bytes": 4}, {"bytes": 4, "payload": {}}, {"bytes": 4, "payload": {"prev_tail_text": "a", "prev_tail_start_s": 1}}):
        out = w._handle_audio_frame_request(request)
        assert out["code"] == "INVALID_REQUEST_FORMAT"
        assert "text" not in out
    # The transcribe() entry point holds the same line, before any model load.
    monkeypatch.setattr(w, "load_model", lambda: decoded.append("load"))
    out = w.transcribe(audio_data=np.zeros(16000, dtype=np.float32))
    assert out["code"] == "INVALID_REQUEST_FORMAT"
    assert decoded == []


@pytest.mark.parametrize(
    "wrong, right, text, expected",
    [
        ("cadiac", r"C:\new\cardiac", "the cadiac study", r"the C:\new\cardiac study"),
        ("foo", r"a\1b", "foo here", r"a\1b here"),
        ("tab", r"x\ty\n", "a tab b", r"a x\ty\n b"),
        ("grp", r"\g<0>!", "a grp", r"a \g<0>!"),
    ],
)
def test_backslash_correction_is_literal(wrong, right, text, expected):
    w.invalidate_vocab_cache()
    assert w.apply_user_vocab(text, {wrong: right}) == expected


def test_every_correction_up_to_the_limit_applies():
    w.invalidate_vocab_cache()
    vocab = {f"w{i}": f"R{i}" for i in range(w.MAX_CORRECTIONS)}
    text = " ".join(vocab)
    assert w.apply_user_vocab(text, vocab) == " ".join(vocab.values())
    # The newest entry (the one the old cut dropped first) is applied.
    assert "R%d" % (w.MAX_CORRECTIONS - 1) in w.apply_user_vocab(text, vocab)


def test_legacy_vocabulary_locations_are_ignored(tmp_path, monkeypatch):
    user_data = tmp_path / "userData"
    user_data.mkdir()
    appdata = tmp_path / "appdata"
    home = tmp_path / "home"
    payload = json.dumps({"corrections": {"legacy": "applied"}})
    for legacy in (
        appdata / "radiology-electron",
        home / "radiology-electron",
        home / ".config" / "radiology-electron",
    ):
        legacy.mkdir(parents=True)
        (legacy / "user_vocab.json").write_text(payload, encoding="utf-8")
    monkeypatch.setattr(w, "app_data_dir", str(user_data))
    monkeypatch.setenv("APPDATA", str(appdata))
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    w.invalidate_vocab_cache()
    assert w.get_user_vocab_path() == user_data.resolve() / "user_vocab.json"
    assert w.load_user_vocab() == {}
    # The app-managed file is the one that applies.
    (user_data / "user_vocab.json").write_text(
        json.dumps({"corrections": {"mine": "used"}}), encoding="utf-8"
    )
    w.invalidate_vocab_cache()
    assert w.load_user_vocab() == {"mine": "used"}
    w.invalidate_vocab_cache()


def test_startup_sweep_spares_a_fresh_staged_file(tmp_path, monkeypatch):
    monkeypatch.setattr(w, "app_data_dir", str(tmp_path))
    fresh = tmp_path / "user_vocab.json.tmp"
    old = tmp_path / "worker.pid.tmp"
    fresh.write_text("{}", encoding="utf-8")
    old.write_text("1", encoding="utf-8")
    past = time.time() - 3600
    os.utime(old, (past, past))
    w._ensure_temp_audio_base()
    assert fresh.exists(), "a save in progress must survive a worker start"
    assert not old.exists(), "stale debris is still swept"


def test_app_data_path_components(tmp_path):
    for name in ("Con.Smith", "aux.team", "x..y", "Dr.Jones"):
        assert w._validate_user_data_path(str(tmp_path / name)) is not None, name
    assert w._validate_user_data_path(str(tmp_path / "CON")) is None
    assert w._validate_user_data_path(str(tmp_path / "..")) is None
    assert w._validate_user_data_path(str(tmp_path / "a" / ".." / "b")) is None


def test_rejected_user_data_path_is_detected(tmp_path):
    """The module-level flag comes from this function: a path main passed that
    the validator rejects (exact device-name component) is flagged; a valid
    path, an unset path, and whitespace are not."""
    assert w._user_data_path_rejected(str(tmp_path / "CON" / "omsat")) is True
    assert w._user_data_path_rejected(str(tmp_path / "userData")) is False
    assert w._user_data_path_rejected(None) is False
    assert w._user_data_path_rejected("   ") is False


def test_rejected_user_data_path_applies_no_vocabulary(tmp_path, monkeypatch):
    """Main's path was rejected, so app_data_dir is the worker's own fallback
    directory. A user_vocab.json there (a file main never writes) is ignored."""
    fallback = tmp_path / "appdata" / "radiology-electron"
    fallback.mkdir(parents=True)
    (fallback / "user_vocab.json").write_text(
        json.dumps({"corrections": {"stale": "applied"}}), encoding="utf-8"
    )
    monkeypatch.setattr(w, "app_data_dir", str(fallback))
    monkeypatch.setattr(w, "_electron_user_data_rejected", True)
    w.invalidate_vocab_cache()
    assert w.get_user_vocab_path() is None
    assert w.load_user_vocab() == {}
    # Control: the same directory is used when main's path was accepted.
    monkeypatch.setattr(w, "_electron_user_data_rejected", False)
    w.invalidate_vocab_cache()
    assert w.load_user_vocab() == {"stale": "applied"}
    w.invalidate_vocab_cache()
