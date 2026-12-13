"""Effective optional-stage state is reported from actual worker initialization."""
import io
import json
import sys
import types

import pytest

import inference_worker as worker


@pytest.fixture
def components(monkeypatch, tmp_path):
    vad_model = tmp_path / "silero_vad.onnx"
    abbreviations = tmp_path / "abbreviations.json"
    dictionary = tmp_path / "frequency_dictionary_en_82_765.txt"
    hotwords = tmp_path / "missing-hotwords.txt"
    vad_model.write_bytes(b"synthetic")
    abbreviations.write_text('{"CT": "computed tomography"}', encoding="utf-8")
    dictionary.write_text("test 1\n", encoding="utf-8")

    options = {"vad_failure": False, "dictionary_failure": False, "spell_calls": 0}

    class Config:
        def __init__(self):
            self.silero_vad = types.SimpleNamespace()

    def detector(_config, **_kwargs):
        if options["vad_failure"]:
            raise RuntimeError("synthetic VAD load failure")
        return object()

    class SymSpell:
        def __init__(self, **_kwargs):
            options["spell_calls"] += 1

        def load_dictionary(self, *_args, **_kwargs):
            return not options["dictionary_failure"]

        def create_dictionary_entry(self, *_args):
            return True

    sherpa = types.ModuleType("sherpa_onnx")
    sherpa.VadModelConfig = Config
    sherpa.VoiceActivityDetector = detector
    symspell = types.ModuleType("symspellpy")
    symspell.__file__ = str(tmp_path / "__init__.py")
    symspell.SymSpell = SymSpell

    monkeypatch.setitem(sys.modules, "sherpa_onnx", sherpa)
    monkeypatch.setitem(sys.modules, "symspellpy", symspell)
    monkeypatch.setattr(worker, "VAD_MODEL_PATH", vad_model)
    monkeypatch.setattr(worker, "ABBREV_PATH", abbreviations)
    monkeypatch.setattr(worker, "HOTWORDS_PATH", hotwords)
    monkeypatch.setattr(worker, "_get_clinical_lexicon", lambda: frozenset())
    monkeypatch.setattr(worker, "_vad", None)
    monkeypatch.setattr(worker, "_symspell", None)
    monkeypatch.setattr(worker, "_abbreviations_cache", None)
    monkeypatch.setattr(worker, "_abbreviations_mtime", 0.0)
    monkeypatch.setattr(worker, "_abbreviations_size", -1)
    return types.SimpleNamespace(
        options=options, vad_model=vad_model, abbreviations=abbreviations
    )


def stage_event(capsys):
    events = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.strip()]
    events = [event for event in events if event.get("payload", {}).get("kind") == "stages"]
    assert len(events) == 1, "startup must emit exactly one stages snapshot"
    assert events[0]["type"] == "event"
    return events[0]["payload"]


@pytest.mark.parametrize("backend", ["sherpa", "openvino"])
@pytest.mark.parametrize("enabled", [False, True])
def test_snapshot_matches_actual_initialization(monkeypatch, components, capsys, backend, enabled):
    monkeypatch.setattr(worker, "INFERENCE_BACKEND", backend)
    monkeypatch.setattr(worker, "ENABLE_ABBREVIATION_EXPANSION", enabled)
    monkeypatch.setattr(worker, "ENABLE_SPELL_CORRECTION", enabled)

    worker._preinit_optional_components()
    payload = stage_event(capsys)

    assert payload["backend"] == backend
    assert payload["stages"] == {
        "vad": "active",
        "abbreviations": "active" if enabled else "disabled",
        "spelling": "active" if enabled else "disabled",
    }
    assert components.options["spell_calls"] == int(enabled)
    assert worker._vad is not None and worker._vad is not False


@pytest.mark.parametrize(
    "failure, expected",
    [
        ("vad_missing", {"vad": "missing", "abbreviations": "active", "spelling": "active"}),
        ("vad_failed", {"vad": "failed", "abbreviations": "active", "spelling": "active"}),
        ("abbreviations_missing", {"vad": "active", "abbreviations": "missing", "spelling": "active"}),
        ("abbreviations_failed", {"vad": "active", "abbreviations": "failed", "spelling": "active"}),
        ("spelling_failed", {"vad": "active", "abbreviations": "active", "spelling": "failed"}),
    ],
)
def test_requested_stages_report_missing_and_failed_dependencies(
    monkeypatch, components, capsys, failure, expected
):
    monkeypatch.setattr(worker, "ENABLE_ABBREVIATION_EXPANSION", True)
    monkeypatch.setattr(worker, "ENABLE_SPELL_CORRECTION", True)
    if failure == "vad_missing":
        components.vad_model.unlink()
    elif failure == "vad_failed":
        components.options["vad_failure"] = True
    elif failure == "abbreviations_missing":
        components.abbreviations.unlink()
    elif failure == "abbreviations_failed":
        components.abbreviations.write_text("{invalid", encoding="utf-8")
    elif failure == "spelling_failed":
        components.options["dictionary_failure"] = True

    worker._preinit_optional_components()
    assert stage_event(capsys)["stages"] == expected


def test_valid_empty_abbreviation_dictionary_is_loaded(monkeypatch, components, capsys):
    monkeypatch.setattr(worker, "ENABLE_ABBREVIATION_EXPANSION", True)
    monkeypatch.setattr(worker, "ENABLE_SPELL_CORRECTION", False)
    components.abbreviations.write_text("{}", encoding="utf-8")

    worker._preinit_optional_components()
    assert stage_event(capsys)["stages"]["abbreviations"] == "active"


def test_worker_main_publishes_snapshot_after_startup(monkeypatch, components, capsys):
    monkeypatch.setattr(worker, "INFERENCE_BACKEND", "sherpa")
    monkeypatch.setattr(worker, "ENABLE_ABBREVIATION_EXPANSION", True)
    monkeypatch.setattr(worker, "ENABLE_SPELL_CORRECTION", True)
    monkeypatch.setattr(worker, "_recognizer", object())
    monkeypatch.setattr(worker, "_check_dependencies", lambda: [])
    monkeypatch.setattr(worker, "load_model", lambda: None)
    monkeypatch.setattr(worker, "warmup", lambda: None)
    monkeypatch.setattr(worker, "_ensure_temp_audio_base", lambda: None)
    monkeypatch.setattr(worker, "_cleanup_on_exit", lambda: None)
    monkeypatch.setattr(worker.atexit, "register", lambda *_args: None)
    monkeypatch.setattr(worker.sys, "stdin", types.SimpleNamespace(buffer=io.BytesIO(b"")))
    monkeypatch.setattr(worker.LogRotator, "set_log_path", lambda *_args: None)
    monkeypatch.setattr(worker.LogRotator, "set_max_log_size_mb", lambda *_args: None)
    monkeypatch.setattr(worker.LogRotator, "rotate_if_needed", lambda: None)

    worker.main()

    payload = stage_event(capsys)
    assert payload["backend"] == "sherpa"
    assert payload["stages"] == {
        "vad": "active", "abbreviations": "active", "spelling": "active"
    }
