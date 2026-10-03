"""CTC decode / backend-env / logging contracts for issue #39 (trace wsk-pr2).

Authored acceptance checks. Every test docstring names the audit F-ID(s) it
pins (AC4 groundwork). Intended destination:
radiology-electron/python/test_ctc_decode_contracts.py

Self-isolating: python/conftest.py (which redirects
ELECTRON_USER_DATA_PATH before the worker import) only loads when this file
lives under python/. When executed from elsewhere (the trace repro dir), this
module sets its own throwaway ELECTRON_USER_DATA_PATH BEFORE importing
inference_worker — the worker resolves app_data_dir and attaches its
worker.log FileHandler exactly once at import time — and locates the worker
package by walking up from this file.
"""

import atexit
import io
import json
import logging
import os
import re
import sys
import tempfile
import types
from pathlib import Path

from collections.abc import Mapping

import numpy as np
import pytest


def _find_worker_dir() -> Path:
    """Locate the directory holding inference_worker.py from this file."""
    here = Path(__file__).resolve()
    for cand in [here.parent, *here.parents]:
        if (cand / "inference_worker.py").exists():
            return cand
        rc = cand / "radiology-electron" / "python" / "inference_worker.py"
        if rc.exists():
            return rc.parent
    raise RuntimeError("inference_worker.py not found above %s" % here)


_WORKER_DIR = _find_worker_dir()

if not os.environ.get("ELECTRON_USER_DATA_PATH"):
    # Running outside python/ (no conftest): isolate before the worker import.
    _ISO_BASE = tempfile.mkdtemp(prefix="ctc_decode_contracts_")
    os.environ["ELECTRON_USER_DATA_PATH"] = _ISO_BASE

    def _close_iso_handlers() -> None:
        for ref in list(getattr(logging, "_handlerList", [])):
            handler = ref()
            name = getattr(handler, "baseFilename", "") if handler else ""
            if name and os.path.normcase(name).startswith(
                os.path.normcase(_ISO_BASE)
            ):
                try:
                    handler.close()
                except OSError:
                    pass

    atexit.register(_close_iso_handlers)

if str(_WORKER_DIR) not in sys.path:
    sys.path.insert(0, str(_WORKER_DIR))

import inference_worker as iw  # noqa: E402  (isolation env set above)


# ── Shared fixtures / fakes ──────────────────────────────────────────────────


class _OVDictMock(Mapping):
    """Production OpenVINO Results shape (F-172 repro): openvino's real
    OVDict (python-runtime/.../openvino/utils/data_helpers/wrappers.py:32)
    subclasses collections.abc.Mapping — NOT dict — with a POSITIONAL
    __getitem__ (obj[0] returns the first output's ndarray) and NO .data
    attribute. Reviewer finding (impl review r1): a dict-subclass mock
    discriminates the wrong attribute — a partial fix keyed on
    isinstance(x, dict) alone passes every gate while real OVDicts fall
    through, so the mock must be a non-dict Mapping."""

    def __init__(self, data):
        self._data = dict(data)

    def __getitem__(self, key):
        if isinstance(key, int):
            return list(self._data.values())[key]
        return self._data[key]

    def __iter__(self):
        return iter(self._data)

    def __len__(self):
        return len(self._data)

    def keys(self):
        return self._data.keys()

    def values(self):
        return self._data.values()


class _DataWrapperMock:
    """Legacy `.data`-bearing wrapper shape (python/test_ctc_simple.py) —
    production must keep decoding these objects."""

    def __init__(self, arr):
        self.data = arr


class _StubTokenizer:
    """Tokenizer stub matching the production decode call shape."""

    def decode(self, tokens, skip_special_tokens=True):
        return " ".join("tok-%d" % t for t in tokens)


_VOCAB = 16
_LOGIT_PEAK = 8.0  # raw-logit magnitude far outside [0, 1] (F-037)


def _ctc_logits_3d(frames):
    """Deterministic (1, T, V) logits: peak _LOGIT_PEAK at each frame's id."""
    arr = np.zeros((1, len(frames), _VOCAB), dtype=np.float32)
    for t, tid in enumerate(frames):
        arr[0, t, tid] = _LOGIT_PEAK
    return arr


# frames [3, blank, 1, 1] -> CTC tokens [3, 1] -> "tok-3 tok-1"
_FRAMES = [3, 0, 1, 1]
_EXPECTED_TEXT = "tok-3 tok-1"


def test_ovdict_input_decodes():
    """F-172 (AC1): the OpenVINO dict-subclass result (positional
    __getitem__, no .data) must decode without the 'truth value of an array
    is ambiguous' ValueError."""
    logits = _OVDictMock({"output.0": _ctc_logits_3d(_FRAMES)})
    text, confidence = iw.ctc_greedy_decode(logits, _StubTokenizer())
    assert text == _EXPECTED_TEXT
    assert 0.0 <= confidence <= 1.0


def test_plain_ndarray_input_decodes():
    """F-036 (AC1): a PLAIN ndarray (which owns ndarray.data, a memoryview)
    must decode — not trip the hasattr(logits, 'data') unwrap into a
    memoryview and fail/return-empty."""
    three_d = _ctc_logits_3d(_FRAMES)
    text3, conf3 = iw.ctc_greedy_decode(three_d, _StubTokenizer())
    assert text3 == _EXPECTED_TEXT
    assert 0.0 <= conf3 <= 1.0
    two_d = three_d[0]
    text2, conf2 = iw.ctc_greedy_decode(two_d, _StubTokenizer())
    assert text2 == _EXPECTED_TEXT
    assert 0.0 <= conf2 <= 1.0


def test_confidence_bounded_for_large_logits():
    """F-037 (AC2a): confidence must be a probability in [0, 1] — the mean of
    RAW max logits (8.0 here) is not. Exercised through the legacy .data
    wrapper, which is the one input shape that reaches the confidence
    computation on the unfixed tree."""
    logits = _DataWrapperMock(_ctc_logits_3d([5, 5, 7])[0])
    text, confidence = iw.ctc_greedy_decode(logits, _StubTokenizer())
    assert text == "tok-5 tok-7"
    assert 0.0 <= confidence <= 1.0, (
        "confidence %r outside [0, 1] — raw-logit mean, not a probability"
        % confidence
    )
    wide_arr = np.full((2, _VOCAB), 100.0, dtype=np.float32)
    wide_arr[0, 3] = 500.0
    wide_arr[1, 4] = 500.0
    _, conf_wide = iw.ctc_greedy_decode(_DataWrapperMock(wide_arr), _StubTokenizer())
    assert 0.0 <= conf_wide <= 1.0


def test_openvino_mocked_model_e2e_run_inference(monkeypatch):
    """AC1 + F-172/F-036/F-037: INFERENCE_BACKEND=openvino end-to-end through
    run_inference with a mocked OpenVINO model — must transcribe (text
    present, no error/code envelope) with bounded confidence. At base the
    OVDict decode crash is swallowed into {'error', 'code':
    'INFERENCE_FAILED'}."""
    monkeypatch.setattr(iw, "INFERENCE_BACKEND", "openvino")
    seen_feeds = []

    class _MockModel:
        def __call__(self, feed):
            seen_feeds.append(feed)
            return _OVDictMock({"output.0": _ctc_logits_3d(_FRAMES)})

    monkeypatch.setattr(iw, "_model", _MockModel())
    monkeypatch.setattr(iw, "_tokenizer", _StubTokenizer())
    audio = np.zeros(16000, dtype=np.float32)  # 1s silence: deterministic
    result = iw.run_inference(audio)
    assert "error" not in result and "code" not in result, (
        "openvino e2e failed: %r" % (result,)
    )
    assert result.get("text") == _EXPECTED_TEXT
    assert 0.0 <= result["confidence"] <= 1.0
    assert isinstance(result.get("latency_ms"), int)
    assert seen_feeds and "input_features" in seen_feeds[0]


def test_sherpa_num_threads_empty_string_guarded(monkeypatch, tmp_path):
    """F-087: SHERPA_NUM_THREADS set-but-empty must fall back to a default,
    not crash int('') inside _load_sherpa_model. sherpa_onnx is absent on
    this host, so a mock module is injected into sys.modules BEFORE the
    loader's import."""
    calls = {}

    class _FakeOfflineRecognizer:
        @staticmethod
        def from_medasr_ctc(**kwargs):
            calls.update(kwargs)
            return types.SimpleNamespace(mock="recognizer")

    fake_module = types.SimpleNamespace(OfflineRecognizer=_FakeOfflineRecognizer)
    monkeypatch.setitem(sys.modules, "sherpa_onnx", fake_module)
    monkeypatch.setattr(iw, "validate_sherpa_model_files", lambda d: None)
    monkeypatch.setattr(iw, "SHERPA_MODEL_DIR", tmp_path)
    monkeypatch.setattr(iw, "_recognizer", None)
    monkeypatch.setattr(iw, "INFERENCE_BACKEND", "sherpa")
    monkeypatch.setenv("SHERPA_NUM_THREADS", "")
    iw._load_sherpa_model()  # must not raise ValueError at base
    assert iw._recognizer is not None, "recognizer was not built"
    num_threads = calls.get("num_threads")
    assert isinstance(num_threads, int) and not isinstance(num_threads, bool)
    assert num_threads >= 1, "empty SHERPA_NUM_THREADS must fall back, got %r" % (
        num_threads,
    )


# ── main()-dispatch harness (F-030, F-096) ───────────────────────────────────


def _run_main_with_stdin(monkeypatch, stream, handle_impl=None, print_impl=None):
    """Drive iw.main() end-to-end with the heavy startup seams mocked:
    dependencies OK, no model load, no warmup, no temp-dir sweep, log
    rotation neutralised. Returns the list of strings passed to print()."""
    monkeypatch.setattr(iw, "_check_dependencies", lambda: [])
    monkeypatch.setattr(iw, "load_model", lambda: None)
    monkeypatch.setattr(iw, "warmup", lambda: None)
    monkeypatch.setattr(iw, "_ensure_temp_audio_base", lambda: None)
    monkeypatch.setattr(
        iw.LogRotator, "set_log_path", classmethod(lambda cls, p: None)
    )
    monkeypatch.setattr(
        iw.LogRotator, "set_max_log_size_mb", classmethod(lambda cls, mb: None)
    )
    monkeypatch.setattr(
        iw.LogRotator, "rotate_if_needed", classmethod(lambda cls: None)
    )
    if handle_impl is not None:
        monkeypatch.setattr(iw, "handle_v2_request", handle_impl)
    printed = []

    def _capture_print(*args, **kwargs):
        printed.append(" ".join(str(a) for a in args))

    monkeypatch.setattr(
        iw, "print", print_impl or _capture_print, raising=False
    )
    monkeypatch.setattr(
        iw.sys, "stdin", types.SimpleNamespace(buffer=io.BytesIO(stream))
    )
    iw.main()
    return printed


def _parse_envelopes(printed):
    envelopes = []
    for text in printed:
        try:
            envelopes.append(json.loads(text))
        except ValueError:
            continue
    return envelopes


def test_fatal_error_print_failure_does_not_escape_dispatch_loop(monkeypatch):
    """F-030 (AC3b adjacent): a print failure (BrokenPipeError) on the
    per-request FATAL_ERROR envelope inside the dispatch loop's except arm
    must be guarded, mirroring the guarded crash-path print — the loop may
    not let the escape kill the worker while stdin still has lines/EOF to
    process."""
    def handle(request):
        raise RuntimeError("deliberate failure for fatal-print guard test")

    def broken_pipe_on_fatal(*args, **kwargs):
        first = str(args[0]) if args else ""
        if "FATAL_ERROR" in first:
            raise BrokenPipeError("simulated closed stdout pipe")
        # every other envelope prints through

    stream = b'{"id":"fatal-1","type":"status","payload":{},"v":1}\n'
    # At base the BrokenPipeError escapes main(); reaching the return is the
    # contract under test.
    _run_main_with_stdin(
        monkeypatch, stream, handle_impl=handle, print_impl=broken_pipe_on_fatal
    )


def test_log_rotation_keeps_backup_and_live_file_written(monkeypatch):
    """F-038 (AC3a): POSIX-style rotation must keep BOTH files written — the
    timestamped backup receives the pre-rotation records and the live
    worker.log receives post-rotation records (the logging handler must
    follow the rotation, not keep the renamed file's fd). RED on the unfixed
    tree: Windows never creates the backup (rename fails under the open fd);
    POSIX writes post-rotation records into the renamed backup instead.

    Harness note: pytest's logging plugin detaches the worker's root
    FileHandler during capture. This test re-attaches the worker's ORIGINAL
    handler instance (created by the worker's own basicConfig, located by
    baseFilename) for its duration — the production instances and the
    production logging path, only re-attached so the file writes are live
    under pytest."""
    # resolve() the env form: the worker's _validate_user_data_path returns
    # Path.resolve(), which expands Windows 8.3 short names (GitHub runners'
    # RUNNER~1 temp prefix) — the handler's baseFilename is therefore the LONG
    # form while the raw env var is the SHORT form (CI-Windows finding,
    # PR #55; normcase alone cannot equate them).
    worker_log = Path(os.environ["ELECTRON_USER_DATA_PATH"]).resolve() / "worker.log"
    assert worker_log.exists(), "worker.log was not created at import time"
    monkeypatch.setattr(iw.LogRotator, "_log_file_path", worker_log)

    prod_handlers = []
    for ref in list(getattr(logging, "_handlerList", [])):
        handler = ref()
        name = getattr(handler, "baseFilename", "") if handler else ""
        if name and os.path.realpath(name) == os.path.realpath(str(worker_log)):
            prod_handlers.append(handler)
    assert prod_handlers, (
        "the worker's FileHandler for worker.log was not found — cannot "
        "exercise the production logging path"
    )
    prev_handlers = logging.root.handlers[:]
    prev_level = iw.logger.level
    logging.root.handlers = list(prev_handlers) + prod_handlers
    # basicConfig(level=INFO) is a no-op under pytest (root already owns
    # pytest's handlers), which leaves the logger at the WARNING default —
    # restore the production INFO intent for this test's records.
    iw.logger.setLevel(logging.INFO)

    pre_marker = "CTC_CONTRACT_PRE_ROTATION_%d_%d" % (os.getpid(), id(worker_log))
    post_marker = "CTC_CONTRACT_POST_ROTATION_%d_%d" % (os.getpid(), id(worker_log))
    try:
        iw.logger.info(pre_marker)
        for handler in prod_handlers:
            handler.flush()
        # Sanity: the record went through the worker's real logging path
        # BEFORE rotating (otherwise the assertions below would be vacuous).
        assert pre_marker in worker_log.read_text(
            encoding="utf-8", errors="replace"
        )

        iw.LogRotator._do_rotation("forced by ctc decode contracts check")

        iw.logger.info(post_marker)
        for handler in prod_handlers:
            handler.flush()
    finally:
        iw.logger.setLevel(prev_level)
        logging.root.handlers = prev_handlers

    backups = [
        p
        for p in worker_log.parent.glob(worker_log.stem + ".*.log")
        if p != worker_log
    ]
    with_pre = [p for p in backups if pre_marker in p.read_text(
        encoding="utf-8", errors="replace")]
    assert with_pre, (
        "no rotated backup contains the pre-rotation records (backups: %s)"
        % [p.name for p in backups]
    )
    live = worker_log.read_text(encoding="utf-8", errors="replace")
    assert post_marker in live, (
        "post-rotation records did not land in the live worker.log — "
        "the FileHandler still writes the rotated-away fd"
    )


def test_stdin_buffer_exclusivity_pinned():
    """F-096 (PRESERVING characterization): the dispatch path reads ONLY
    sys.stdin.buffer (binary) — _read_exact/_drain_frame_bytes read(),
    _resync_to_envelope/loop readline — and never touches the text-mode
    sys.stdin layer on the same fd."""
    source = (_WORKER_DIR / "inference_worker.py").read_text(encoding="utf-8")
    assert "_read_envelope_line(sys.stdin.buffer)" in source, (
        "dispatch loop must feed _read_envelope_line from sys.stdin.buffer"
    )
    assert "sys.stdin.buffer.read(" in source, (
        "_read_exact/_drain_frame_bytes must read sys.stdin.buffer"
    )
    assert "sys.stdin.buffer.readline(" in source, (
        "_resync_to_envelope must readline sys.stdin.buffer"
    )
    text_mode_reads = re.findall(r"sys\.stdin\.(?!buffer\b)", source)
    assert text_mode_reads == [], (
        "worker must never read the text-mode sys.stdin layer: %r"
        % (text_mode_reads[:3],)
    )


def test_dispatch_oversized_line_resyncs_and_dispatches_recovered(monkeypatch):
    """F-096 (PRESERVING characterization): the dispatch loop's oversized-line
    branch rejects with REQUEST_TOO_LARGE, then resyncs to the next envelope
    and dispatches it (the post-corruption request is not stranded)."""
    oversized = b"x" * (iw._MAX_ENVELOPE_BYTES + 16) + b"\n"
    recovered = b'{"id":"recovered-1","type":"ping","payload":{},"v":1}\n'
    printed = _run_main_with_stdin(monkeypatch, oversized + recovered)
    envelopes = _parse_envelopes(printed)
    too_large = [
        e
        for e in envelopes
        if e.get("type") == "error"
        and (e.get("payload") or {}).get("code") == "REQUEST_TOO_LARGE"
    ]
    assert too_large, "no REQUEST_TOO_LARGE error envelope was printed"
    pong = [
        e
        for e in envelopes
        if e.get("id") == "recovered-1"
        and e.get("type") == "result"
        and (e.get("payload") or {}).get("status") == "pong"
    ]
    assert pong, (
        "oversized-line recovery did not dispatch the next valid envelope: %r"
        % (envelopes[:6],)
    )


def test_unknown_log_level_warns_and_falls_back(tmp_path):
    """F-089a (AC2/AC3 robustness — honest env handling): an unknown
    LOG_LEVEL must not silently become INFO (inference_worker.py:620/:633
    resolves it via getattr(logging, log_level, logging.INFO)). The worker
    must still import cleanly (exit 0) AND emit a stderr warning naming both
    the variable and the invalid value, with the documented INFO fallback.
    Seam: subprocess import of the real module with an isolated
    ELECTRON_USER_DATA_PATH (the level is resolved once at import time, so
    an in-process call cannot re-enter it)."""
    import subprocess

    env = os.environ.copy()
    env["LOG_LEVEL"] = "BOGUS"
    env["ELECTRON_USER_DATA_PATH"] = str(tmp_path)
    proc = subprocess.run(
        [sys.executable, "-c", "import inference_worker"],
        cwd=str(_WORKER_DIR),
        env=env,
        capture_output=True,
        text=True,
        errors="replace",
        timeout=60,
    )
    assert proc.returncode == 0, (
        "worker must import cleanly under an unknown LOG_LEVEL; stderr tail:"
        "\n%s" % (proc.stderr[-800:],)
    )
    warned = [
        line
        for line in (proc.stderr + proc.stdout).splitlines()
        if "LOG_LEVEL" in line and "BOGUS" in line
    ]
    assert warned, (
        "unknown LOG_LEVEL=BOGUS was swallowed silently — no stderr line "
        "names both the variable and the invalid value. stderr tail:\n%s"
        % (proc.stderr[-800:],)
    )


def test_unknown_ov_config_mode_warns(caplog, monkeypatch):
    """F-089b (honest env handling): _configure_openvino
    (inference_worker.py:1848-1859) maps ANY value other than exactly
    'baseline' to OV_CONFIG_TUNED silently — an unknown value must WARN
    naming the variable and the value while still selecting a valid mode;
    the exact value 'baseline' must keep selecting the baseline config
    (PRESERVING sanity in the same test)."""
    with caplog.at_level(logging.INFO, logger="inference_worker"):
        monkeypatch.setenv("OV_CONFIG_MODE", "bogus-mode")
        cfg = {}
        iw._configure_openvino(cfg)

    warnings_seen = [
        r.getMessage()
        for r in caplog.records
        if r.levelno >= logging.WARNING
        and "OV_CONFIG_MODE" in r.getMessage()
        and "bogus-mode" in r.getMessage()
    ]
    assert warnings_seen, (
        "unknown OV_CONFIG_MODE='bogus-mode' selected a config silently; "
        "captured: %r" % [r.getMessage() for r in caplog.records]
    )
    assert cfg in (dict(iw.OV_CONFIG_TUNED), dict(iw.OV_CONFIG_BASELINE)), (
        "fallback must still apply a valid OpenVINO config, got %r" % (cfg,)
    )
    selected = [
        r.getMessage() for r in caplog.records if "OV_CONFIG_" in r.getMessage()
    ]
    assert selected, "no log line states which OpenVINO config was applied"

    caplog.clear()
    with caplog.at_level(logging.INFO, logger="inference_worker"):
        monkeypatch.setenv("OV_CONFIG_MODE", "baseline")
        cfg_baseline = {}
        iw._configure_openvino(cfg_baseline)
    assert cfg_baseline == dict(iw.OV_CONFIG_BASELINE), (
        "OV_CONFIG_MODE=baseline must keep selecting OV_CONFIG_BASELINE"
    )
    assert any(
        "Using OV_CONFIG_BASELINE" in r.getMessage() for r in caplog.records
    ), "the baseline-selection log line must still fire (PRESERVING)"
    assert not [
        r.getMessage()
        for r in caplog.records
        if r.levelno >= logging.WARNING and "bogus-mode" in r.getMessage()
    ], "no stale warning should fire for the valid 'baseline' value"
