"""Real-model smoke test (issue #75, audit D-03 / E-02).

Starts the real worker as a subprocess with the real MedASR int8 model, feeds
it a fixed recording over the wire protocol in the same overlapping windows the
renderer's WindowScheduler sends (20 s windows every 18 s, each owning the span
between the overlap midpoints, with the previous window's tail for the seam),
and asserts each window's text exactly. Nothing is mocked: a change to the
engine, the decode path, the seam handling, the spoken-punctuation rendering or
the default post-processing changes the text and turns this red.

Inputs (provisioned at build time only; the installed app never networks):
- data/models/medasr-onnx/model.int8.onnx, installed with
  `npm run fetch-assets -- --only model.int8.onnx --from <dir>` after
  downloading it from the source recorded in models/MODEL_MANIFEST.md.
- The model package's test recording test_wavs/0.wav from the same source,
  named by OMSAT_SMOKE_AUDIO.

Without them the test skips with the reason. OMSAT_REQUIRE_REAL_MODEL=1 (set
by the CI job) turns a missing input into a failure, so the job can never pass
without transcribing.

Runs in its own subprocess on purpose: other test modules replace
sherpa_onnx and symspellpy in sys.modules with stubs, and an in-process run in
the same session could transcribe through a stub.
"""

import hashlib
import io
import json
import os
import queue
import re
import subprocess
import sys
import threading
import time
import wave
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
WORKER = HERE / "inference_worker.py"
MODEL = HERE.parent / "data" / "models" / "medasr-onnx" / "model.int8.onnx"
# Golden hash of the model, as recorded in models/MODEL_MANIFEST.md.
MODEL_SHA256 = "2c20f03265ee6144c566fd18b0f7bbb4f0d005d11ce9440dd641920210f4c33a"
# test_wavs/0.wav of huggingface.co/csukuangfj/sherpa-onnx-medasr-ctc-en-int8-2025-12-25
# at revision 780221e413159bd82fcbd728632213cdf1b2bc81: a 43.8 s, 16 kHz mono
# CT chest report dictated with spoken punctuation.
AUDIO_SHA256 = "f762591b44f3672e4b5b464d89912d43e12510082a8471c5fb85ec03dcb9d794"

# The renderer's schedule (src/renderer/src/lib/windowScheduler.ts).
SAMPLE_RATE = 16000
WINDOW_SECONDS = 20
STRIDE_SECONDS = 18
HALF_OVERLAP_SECONDS = (WINDOW_SECONDS - STRIDE_SECONDS) / 2

# What the worker returns for each window of 0.wav with the shipped defaults
# (abbreviation and spelling stages off).
EXPECTED_WINDOW_TEXTS = [
    "Exam Type: CT chest PE protocol. Indication: 54-year-old female, shortness"
    " of breath, evaluate for PE. Technique: Standard protocol. Findings:"
    " Pulmonary vasculature: The main PA is patent. There are filling defects in"
    " the segmental",
    "branches of the right lower lobe, compatible with acute PE. No saddle"
    " embolus. Lungs: No pneumothorax. Small bilateral effusions, right greater"
    " than left.\n\nImpression:",
    # "colon" after "Impression" starts just past the seam, so the last window
    # opens with the mark; the renderer's joinTranscript attaches it.
    ": Acute segmental PE, right lower lobe.",
]

STARTUP_TIMEOUT_S = 600
REQUEST_TIMEOUT_S = 300


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def _missing_input() -> str:
    """Why the smoke cannot run, or "" when every input is present and genuine."""
    if not MODEL.is_file():
        return f"model not installed at {MODEL}"
    if _sha256(MODEL) != MODEL_SHA256:
        return f"{MODEL} does not match the golden hash in models/MODEL_MANIFEST.md"
    audio = os.environ.get("OMSAT_SMOKE_AUDIO", "")
    if not audio:
        return "OMSAT_SMOKE_AUDIO does not name the test recording"
    if not Path(audio).is_file():
        return f"test recording not found at {audio}"
    if _sha256(Path(audio)) != AUDIO_SHA256:
        return f"{audio} is not the recorded test_wavs/0.wav"
    return ""


def _require_inputs() -> Path:
    reason = _missing_input()
    if reason:
        if os.environ.get("OMSAT_REQUIRE_REAL_MODEL") == "1":
            pytest.fail(f"OMSAT_REQUIRE_REAL_MODEL=1 but {reason}")
        pytest.skip(reason)
    return Path(os.environ["OMSAT_SMOKE_AUDIO"])


def _read_pcm16(path: Path) -> bytes:
    with wave.open(str(path), "rb") as reader:
        assert reader.getnchannels() == 1, "test recording must be mono"
        assert reader.getsampwidth() == 2, "test recording must be 16-bit PCM"
        assert reader.getframerate() == SAMPLE_RATE, "test recording must be 16 kHz"
        return reader.readframes(reader.getnframes())


def _wav_bytes(pcm16: bytes) -> bytes:
    """The window as the renderer sends it: a 16 kHz mono 16-bit PCM WAV."""
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as writer:
        writer.setnchannels(1)
        writer.setsampwidth(2)
        writer.setframerate(SAMPLE_RATE)
        writer.writeframes(pcm16)
    return buffer.getvalue()


def schedule_windows(total_samples: int):
    """The commits WindowScheduler emits for a recording of total_samples:
    (first_sample, end_sample, keep_from_s, keep_to_s) per window, with
    keep_to_s None for the final window, which owns everything to the end."""
    window = WINDOW_SECONDS * SAMPLE_RATE
    stride = STRIDE_SECONDS * SAMPLE_RATE
    windows = []
    start = 0
    while start + window <= total_samples:
        keep_from = 0.0 if not windows else HALF_OVERLAP_SECONDS
        windows.append((start, start + window, keep_from, STRIDE_SECONDS + HALF_OVERLAP_SECONDS))
        start += stride
    pending = total_samples - start
    keep_from = 0.0 if not windows else HALF_OVERLAP_SECONDS
    if pending > keep_from * SAMPLE_RATE:
        windows.append((start, total_samples, keep_from, None))
    return windows


def test_schedule_matches_the_renderer():
    """The schedule this test drives is the renderer's: three windows for the
    43.8 s recording, owning [0,19), [1,19) and [1,end) of their windows.
    src/renderer/__tests__/window-scheduler.test.ts pins the same tuples
    against WindowScheduler itself, so the two sides cannot drift apart
    silently."""
    assert schedule_windows(int(43.8 * SAMPLE_RATE)) == [
        (0, 320000, 0.0, 19.0),
        (288000, 608000, 1.0, 19.0),
        (576000, 700800, 1.0, None),
    ]
    # A recording shorter than one window is one final window owning it all.
    assert schedule_windows(5 * SAMPLE_RATE) == [(0, 80000, 0.0, None)]


SUPERVISION_TS = HERE.parent / "src" / "main" / "worker-supervision.ts"
# Test-harness switches that are not app settings; never forwarded.
_HARNESS_FLAGS = {"OMSAT_REQUIRE_REAL_MODEL", "OMSAT_SMOKE_AUDIO"}
# App settings this smoke pins to the shipped defaults (sherpa backend,
# optional post-processing stages off) by not forwarding them.
_DEFAULTED_FLAGS = {"INFERENCE_BACKEND", "OMSAT_ABBREVIATIONS", "OMSAT_SPELL_CORRECT"}


def _passthrough_names() -> set:
    """The worker env allow-list, read from main's own source
    (WORKER_ENV_PASSTHROUGH in src/main/worker-supervision.ts)."""
    source = SUPERVISION_TS.read_text(encoding="utf-8")
    match = re.search(r"WORKER_ENV_PASSTHROUGH[^=]*=\s*\[(.*?)\];", source, re.S)
    assert match, f"WORKER_ENV_PASSTHROUGH not found in {SUPERVISION_TS}"
    names = set(re.findall(r'"([^"]+)"', match.group(1)))
    assert "PATH" in names and "SYSTEMROOT" in names, names
    return {name.upper() for name in names}


def worker_env(parent, user_data: Path) -> dict:
    """The environment main gives the worker (buildWorkerEnv in
    worker-supervision.ts plus the explicit values in index.ts): the
    allow-listed parent variables and OMSAT_* flags, then main's explicit
    offline and I/O settings on top."""
    threads = str(_derived_threads(parent))
    sherpa = _get(parent, "SHERPA_NUM_THREADS")
    explicit = {
        "ELECTRON_USER_DATA_PATH": str(user_data),
        "HF_HUB_OFFLINE": "1",
        "TRANSFORMERS_OFFLINE": "1",
        "PYTHONUNBUFFERED": "1",
        "PYTHONUTF8": "1",
        "PYTHONNOUSERSITE": "1",
        "OMP_NUM_THREADS": threads,
        "MKL_NUM_THREADS": threads,
        "TBB_NUM_THREADS": threads,
        "OPENBLAS_NUM_THREADS": threads,
        "INTRA_OP_NUM_THREADS": threads,
        "INTER_OP_NUM_THREADS": "1",
        # main sends resolveBackend(INFERENCE_BACKEND); the smoke pins the
        # shipped default.
        "INFERENCE_BACKEND": "sherpa",
        "OMSAT_NUM_THREADS": threads,
        # An explicit SHERPA_NUM_THREADS still wins, even when empty
        # (index.ts uses ??, F-087).
        "SHERPA_NUM_THREADS": sherpa if sherpa is not None else threads,
    }
    explicit_upper = {key.upper() for key in explicit}
    allowed = _passthrough_names()
    env = {}
    for key, value in parent.items():
        upper = key.upper()
        # buildWorkerEnv: an explicit key replaces every parent spelling of it.
        if upper in explicit_upper or upper in _HARNESS_FLAGS or upper in _DEFAULTED_FLAGS:
            continue
        if upper in allowed or upper.startswith("OMSAT_"):
            env[key] = value
    env.update(explicit)
    return env


def _get(parent, name):
    """Case-insensitive lookup, as a Windows environment is."""
    for key, value in parent.items():
        if key.upper() == name:
            return value
    return None


def _derived_threads(parent) -> int:
    """main's deriveThreadCount (src/main/index.ts): a strict positive-integer
    OMSAT_NUM_THREADS wins, else max(2, min(logical CPUs, 8))."""
    raw = _get(parent, "OMSAT_NUM_THREADS")
    if raw is not None and re.fullmatch(r"[1-9][0-9]*", raw.strip()):
        return int(raw.strip())
    return max(2, min(os.cpu_count() or 2, 8))


def test_worker_env_mirrors_main():
    parent = {
        "PATH": "p", "SystemRoot": "s", "OMSAT_TRACE": "1", "SECRET_TOKEN": "x",
        "HF_HUB_OFFLINE": "0", "INFERENCE_BACKEND": "openvino",
        "OMSAT_SPELL_CORRECT": "1", "OMSAT_REQUIRE_REAL_MODEL": "1",
    }
    env = worker_env(parent, Path("ud"))
    assert env["PATH"] == "p" and env["SystemRoot"] == "s" and env["OMSAT_TRACE"] == "1"
    assert "SECRET_TOKEN" not in env
    assert env["HF_HUB_OFFLINE"] == "1"
    assert env["PYTHONNOUSERSITE"] == "1"
    assert env["INFERENCE_BACKEND"] == "sherpa"
    for name in ("OMSAT_SPELL_CORRECT", "OMSAT_REQUIRE_REAL_MODEL"):
        assert name not in env
    # main's thread budget: derived, and an explicit SHERPA_NUM_THREADS wins.
    expected = str(max(2, min(os.cpu_count() or 2, 8)))
    assert env["OMP_NUM_THREADS"] == env["OMSAT_NUM_THREADS"] == env["SHERPA_NUM_THREADS"] == expected
    assert env["INTER_OP_NUM_THREADS"] == "1"
    pinned = worker_env({"OMSAT_NUM_THREADS": "3", "SHERPA_NUM_THREADS": "1"}, Path("ud"))
    assert pinned["OMP_NUM_THREADS"] == "3" and pinned["SHERPA_NUM_THREADS"] == "1"
    assert worker_env({"OMSAT_NUM_THREADS": "3.7"}, Path("ud"))["OMP_NUM_THREADS"] == expected
    # An explicitly empty SHERPA_NUM_THREADS is forwarded as is (main's ??),
    # and an explicit key replaces every parent spelling of it.
    assert worker_env({"SHERPA_NUM_THREADS": ""}, Path("ud"))["SHERPA_NUM_THREADS"] == ""
    mixed = worker_env({"omsat_num_threads": "5", "hf_hub_offline": "0"}, Path("ud"))
    assert [k for k in mixed if k.upper() == "OMSAT_NUM_THREADS"] == ["OMSAT_NUM_THREADS"]
    assert mixed["OMSAT_NUM_THREADS"] == "5"
    assert [k for k in mixed if k.upper() == "HF_HUB_OFFLINE"] == ["HF_HUB_OFFLINE"]


class _Worker:
    """The real worker over its v1 wire protocol (newline-delimited JSON
    envelopes; an audio header announces a binary frame of `bytes` length)."""

    def __init__(self, user_data: Path, script: Path = WORKER):
        env = worker_env(os.environ, user_data)
        self.proc = subprocess.Popen(
            [sys.executable, "-u", str(script)],
            cwd=str(HERE),
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        self.lines: "queue.Queue[bytes]" = queue.Queue()
        self.stderr = []
        threading.Thread(target=self._pump, args=(self.proc.stdout, self.lines.put), daemon=True).start()
        threading.Thread(target=self._pump, args=(self.proc.stderr, self.stderr.append), daemon=True).start()

    @staticmethod
    def _pump(stream, sink):
        for line in iter(stream.readline, b""):
            sink(line)

    def _diagnostics(self) -> str:
        return b"".join(self.stderr[-60:]).decode("utf-8", "replace")

    def next_envelope(self, deadline: float) -> dict:
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise AssertionError(f"worker timed out\n{self._diagnostics()}")
            try:
                line = self.lines.get(timeout=min(remaining, 1.0))
            except queue.Empty:
                if self.proc.poll() is not None:
                    raise AssertionError(
                        f"worker exited with {self.proc.returncode}\n{self._diagnostics()}"
                    )
                continue
            try:
                return json.loads(line)
            except ValueError:
                continue  # a non-protocol line; the protocol reader ignores these too

    def wait_ready(self) -> dict:
        deadline = time.monotonic() + STARTUP_TIMEOUT_S
        while True:
            envelope = self.next_envelope(deadline)
            payload = envelope.get("payload") or {}
            if envelope.get("type") != "event":
                continue
            if payload.get("kind") == "ready":
                return payload
            # Anything but a clean start: a status/error report, or a backend
            # switch or degraded-backend notice before ready.
            if payload.get("kind") in ("status", "backend-status", "backend-changed"):
                raise AssertionError(f"worker did not start cleanly: {payload}\n{self._diagnostics()}")

    def transcribe(self, req_id: str, wav: bytes, payload: dict) -> dict:
        header = {"id": req_id, "type": "audio", "bytes": len(wav), "payload": payload, "v": 1}
        self.proc.stdin.write(json.dumps(header).encode("utf-8") + b"\n" + wav)
        self.proc.stdin.flush()
        deadline = time.monotonic() + REQUEST_TIMEOUT_S
        while True:
            envelope = self.next_envelope(deadline)
            if envelope.get("id") == req_id:
                assert envelope.get("type") == "result", envelope
                return envelope["payload"]

    def close(self) -> None:
        try:
            if self.proc.poll() is None:
                bye = {"id": "bye", "type": "shutdown", "payload": {}, "v": 1}
                self.proc.stdin.write(json.dumps(bye).encode("utf-8") + b"\n")
                self.proc.stdin.flush()
                self.proc.stdin.close()
                self.proc.wait(timeout=60)
        except (OSError, subprocess.TimeoutExpired):
            pass
        finally:
            if self.proc.poll() is None:
                self.proc.kill()
                self.proc.wait(timeout=30)


_FAKE_WORKER = """
import json, os, sys
events = json.loads(os.environ.get("OMSAT_FAKE_EVENTS", "[]"))
for kind in events:
    payload = {"kind": kind}
    if kind == "env":
        payload["env"] = sorted(os.environ)
    print(json.dumps({"id": "w", "type": "event", "payload": payload, "v": 1}), flush=True)
sys.stdin.read()
"""


def _fake_worker(tmp_path, monkeypatch, events) -> Path:
    """A stand-in worker that emits the given event kinds ("env" reports its
    environment's names). The event list travels as an OMSAT_* variable,
    which main's allow-list forwards."""
    script = tmp_path / "fake_worker.py"
    script.write_text(_FAKE_WORKER, encoding="utf-8")
    monkeypatch.setenv("OMSAT_FAKE_EVENTS", json.dumps(events))
    return script


def test_worker_gets_main_env_not_the_parent_env(tmp_path, monkeypatch):
    monkeypatch.setenv("SECRET_TOKEN", "do-not-forward")
    script = _fake_worker(tmp_path, monkeypatch, ["env"])
    worker = _Worker(tmp_path / "ud", script=script)
    try:
        envelope = worker.next_envelope(time.monotonic() + 60)
    finally:
        worker.close()
    names = {name.upper() for name in envelope["payload"]["env"]}
    assert "SECRET_TOKEN" not in names
    assert "HF_HUB_OFFLINE" in names and "OMP_NUM_THREADS" in names


@pytest.mark.parametrize("kind", ["status", "backend-status", "backend-changed"])
def test_wait_ready_fails_fast_on_a_bad_start(tmp_path, monkeypatch, kind):
    script = _fake_worker(tmp_path, monkeypatch, [kind, "ready"])
    worker = _Worker(tmp_path / "ud", script=script)
    try:
        with pytest.raises(AssertionError, match="did not start cleanly"):
            worker.wait_ready()
    finally:
        worker.close()


def transcribe_recording(audio: Path, user_data: Path):
    """Each window's response for the recording, sent as the renderer sends it."""
    pcm = _read_pcm16(audio)
    worker = _Worker(user_data)
    try:
        ready = worker.wait_ready()
        assert ready.get("backend") == "sherpa", f"worker started on {ready.get('backend')}"
        responses = []
        tail = None
        for index, (first, end, keep_from, keep_to) in enumerate(schedule_windows(len(pcm) // 2)):
            payload = {"keep_from_s": keep_from, "keep_to_s": keep_to}
            if tail is not None:
                payload["prev_tail_text"] = tail[0]
                payload["prev_tail_start_s"] = tail[1]
            response = worker.transcribe(f"window-{index}", _wav_bytes(pcm[first * 2 : end * 2]), payload)
            assert "error" not in response, f"window {index} failed: {response}"
            responses.append(response)
            # useAudioRecorder.ts: the tail of a non-final window, moved into
            # the next window's seconds.
            tail = None
            if response.get("tail") and keep_to is not None:
                tail = (response["tail"]["text"], response["tail"]["start_s"] - STRIDE_SECONDS)
        return responses
    finally:
        worker.close()


def test_real_model_transcribes_the_recording_exactly(tmp_path):
    audio = _require_inputs()
    responses = transcribe_recording(audio, tmp_path / "userData")
    texts = [response["text"] for response in responses]
    assert texts == EXPECTED_WINDOW_TEXTS
    assert all(response.get("backend") == "sherpa" for response in responses)
