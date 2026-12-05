"""Release builds ship the sherpa-onnx engine only (openvino_model.bin has no
public non-gated source and is not bundled). The worker must then fail with a
clear, non-retryable error instead of a misleading OpenVINO dependency or
model-load failure: when sherpa-onnx cannot import and no OpenVINO weights are
bundled, and when INFERENCE_BACKEND=openvino is requested without them.

Drives iw.main() with the heavy startup seams mocked and records the events
the worker would emit on stdout.
"""

import io
import types

import pytest

import inference_worker as iw


@pytest.fixture
def worker(monkeypatch, tmp_path):
    """main() harness: records emitted events, empty stdin, MODEL_DIR in tmp."""
    events = []
    calls = {"load_model": 0, "dep_checks": 0}
    model_dir = tmp_path / "medasr-openvino"
    model_dir.mkdir()

    monkeypatch.setattr(iw, "MODEL_DIR", model_dir)
    monkeypatch.setattr(
        iw, "_emit_event", lambda kind, **fields: events.append({"kind": kind, **fields})
    )

    def _load_model():
        calls["load_model"] += 1

    monkeypatch.setattr(iw, "load_model", _load_model)
    monkeypatch.setattr(iw, "warmup", lambda: None)
    monkeypatch.setattr(iw, "_ensure_temp_audio_base", lambda: None)
    monkeypatch.setattr(iw, "_preinit_optional_components", lambda: None)
    for name in ("set_log_path", "set_max_log_size_mb"):
        monkeypatch.setattr(iw.LogRotator, name, classmethod(lambda cls, v: None))
    monkeypatch.setattr(iw.LogRotator, "rotate_if_needed", classmethod(lambda cls: None))
    monkeypatch.setattr(iw.sys, "stdin", types.SimpleNamespace(buffer=io.BytesIO(b"")))
    monkeypatch.setattr(iw, "_recognizer", object())
    monkeypatch.setattr(iw, "_model", object())

    def set_deps(*results):
        queue = list(results)

        def _check():
            calls["dep_checks"] += 1
            return queue.pop(0) if queue else []

        monkeypatch.setattr(iw, "_check_dependencies", _check)

    def add_bin(content=b"weights"):
        (model_dir / "openvino_model.bin").write_bytes(content)

    return types.SimpleNamespace(
        events=events, calls=calls, set_deps=set_deps, add_bin=add_bin, monkeypatch=monkeypatch
    )


def _errors(events):
    return [e for e in events if e["kind"] == "backend-status" and e.get("status") == "error"]


def test_sherpa_import_failure_without_openvino_weights_is_a_clear_error(worker):
    worker.set_deps([("sherpa_onnx", "DLL load failed")])
    with pytest.raises(SystemExit) as exc:
        iw.main()
    assert exc.value.code == 1
    errors = _errors(worker.events)
    assert len(errors) == 1
    assert errors[0]["error"] == "IMPORT_FAILED"  # non-retryable in main
    assert "sherpa-onnx" in errors[0]["message"]
    assert "DLL load failed" in errors[0]["message"]
    assert "OpenVINO fallback engine is not available" in errors[0]["message"]
    # No silent flip to a backend that cannot load, no model load attempted.
    assert not [e for e in worker.events if e["kind"] == "backend-changed"]
    assert iw.INFERENCE_BACKEND == "sherpa"
    assert worker.calls["load_model"] == 0
    assert worker.calls["dep_checks"] == 1  # the OpenVINO deps were never probed


def test_sherpa_import_failure_with_openvino_weights_still_falls_back(worker):
    worker.add_bin()
    worker.set_deps([("sherpa_onnx", "boom")], [])
    iw.main()
    changed = [e for e in worker.events if e["kind"] == "backend-changed"]
    assert len(changed) == 1
    assert (changed[0]["from"], changed[0]["to"]) == ("sherpa", "openvino")
    assert not _errors(worker.events)
    assert iw.INFERENCE_BACKEND == "openvino"
    assert worker.calls["load_model"] == 1


def test_sherpa_import_failure_with_empty_openvino_weights_is_a_clear_error(worker):
    worker.add_bin(b"")
    worker.set_deps([("sherpa_onnx", "boom")])
    with pytest.raises(SystemExit):
        iw.main()
    assert "OpenVINO fallback engine is not available" in _errors(worker.events)[0]["message"]


def test_explicit_openvino_backend_without_weights_is_a_clear_error(worker):
    worker.monkeypatch.setattr(iw, "INFERENCE_BACKEND", "openvino")
    worker.set_deps([("torch", "No module named 'torch'")])
    with pytest.raises(SystemExit) as exc:
        iw.main()
    assert exc.value.code == 1
    errors = _errors(worker.events)
    assert len(errors) == 1
    assert errors[0]["error"] == "IMPORT_FAILED"
    assert "INFERENCE_BACKEND=openvino" in errors[0]["message"]
    assert "openvino_model.bin is not bundled" in errors[0]["message"]
    assert "torch" not in errors[0]["message"]  # not the misleading dependency list
    assert worker.calls["load_model"] == 0
    # The weights check runs BEFORE the dependency check, so the OpenVINO
    # packages are never even probed (a real check would import openvino/torch).
    assert worker.calls["dep_checks"] == 0


def test_explicit_openvino_backend_with_weights_proceeds(worker):
    worker.monkeypatch.setattr(iw, "INFERENCE_BACKEND", "openvino")
    worker.add_bin()
    worker.set_deps([])
    iw.main()
    assert not _errors(worker.events)
    assert worker.calls["load_model"] == 1
