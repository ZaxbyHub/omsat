"""Overlapping-window decoding: each window returns only the words it owns.

The renderer sends 20 s windows every 18 s with the span of the window whose
words the request owns (overlap midpoint to overlap midpoint). These tests pin
the word selection, the treatment of multi-word spoken commands at a cut, the
header parsing, and that a windowed request bypasses the chunk-era audio tail
and text stitching.
"""

import sys
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).parent))

import inference_worker as w  # noqa: E402

INF = float("inf")


def toks(*pairs):
    """(token, start) pairs -> (tokens, timestamps)."""
    return [p[0] for p in pairs], [p[1] for p in pairs]


# The token shape sherpa-onnx returns for MedASR: a leading space starts a
# word, and spoken commands decode as several words.
SAMPLE = toks(
    (" no", 0.2), (" ac", 0.5), ("ute", 0.6), (" fracture", 0.9),
    (" {", 1.4), ("period", 1.5), ("}", 1.6),
    (" {", 1.8), ("new", 1.9), (" ", 2.0), ("paragraph", 2.1), ("}", 2.2),
    (" [", 2.6), ("HISTORY", 2.7), (" OF", 2.9), (" PRESENT", 3.0), (" ILLNESS", 3.2), ("]", 3.4),
    (" pain", 3.8),
)


def test_whole_window_keeps_everything():
    out = w.select_window_text(*SAMPLE, 0.0, INF)
    assert out == "no acute fracture {period} {new paragraph} [HISTORY OF PRESENT ILLNESS] pain"


def test_words_are_kept_by_their_start_inside_the_span():
    assert w.select_window_text(*SAMPLE, 0.0, 0.9) == "no acute"
    assert w.select_window_text(*SAMPLE, 0.9, 1.4) == "fracture"


def test_a_spoken_command_crossing_the_cut_goes_whole_to_the_side_it_starts_on():
    # "{new paragraph}" starts at 1.8 and ends at 2.2; a cut at 2.0 splits it.
    assert w.select_window_text(*SAMPLE, 0.0, 2.0).endswith("{new paragraph}")
    assert "paragraph" not in w.select_window_text(*SAMPLE, 2.0, INF)


def test_a_header_crossing_the_cut_goes_whole_to_the_side_it_starts_on():
    left = w.select_window_text(*SAMPLE, 0.0, 3.0)
    right = w.select_window_text(*SAMPLE, 3.0, INF)
    assert left.endswith("[HISTORY OF PRESENT ILLNESS]")
    assert right == "pain"


def test_adjacent_spans_partition_the_words_exactly_once():
    cuts = [0.0, 0.7, 1.45, 2.0, 2.65, 3.3, INF]
    parts = [w.select_window_text(*SAMPLE, a, b) for a, b in zip(cuts, cuts[1:])]
    assert " ".join(p for p in parts if p) == w.select_window_text(*SAMPLE, 0.0, INF)


def test_unclosed_bracket_stays_a_plain_word():
    tokens, stamps = toks((" {", 0.1), ("new", 0.2), (" fracture", 0.5), (" seen", 0.9))
    assert w.select_window_text(tokens, stamps, 0.0, INF) == "{new fracture seen"
    assert w.select_window_text(tokens, stamps, 0.4, INF) == "fracture seen"


def test_a_word_run_into_a_command_is_its_own_word():
    # Seen on real audio: "{new paragraph}" then "Dis" of the next header
    # with no leading space. "Dis" starts outside the span and must not ride
    # along with the kept command.
    tokens, stamps = toks(
        (" {", 18.0), ("new", 18.1), (" ", 18.2), ("paragraph", 18.3), ("}", 18.4),
        ("Dis", 19.2), ("charge", 19.3),
    )
    assert w.select_window_text(tokens, stamps, 0.0, 19.0) == "{new paragraph}"
    assert w.select_window_text(tokens, stamps, 19.0, INF) == "Discharge"


def test_seam_duplicate_is_dropped_by_text_and_time():
    # Window N kept "normocephalic" at 18.96 s; window N+1 sees it at 1.00 s
    # (19.00 s absolute). Its tail arrives as start 18.96 - 18 = 0.96.
    tokens, stamps = toks((" normo", 1.00), ("cephalic", 1.1), (" head", 1.6))
    tail = ("normocephalic", 0.96)
    assert w.select_window_text(tokens, stamps, 1.0, INF, tail) == "head"
    # A different word, or the same word well away from the seam, is kept.
    assert w.select_window_text(tokens, stamps, 1.0, INF, ("atraumatic", 0.96)) == "normocephalic head"
    assert w.select_window_text(tokens, stamps, 1.0, INF, ("normocephalic", 0.5)) == "normocephalic head"
    # Only the first kept unit is ever compared.
    tokens2, stamps2 = toks((" head", 1.0), (" head", 1.05))
    assert w.select_window_text(tokens2, stamps2, 1.0, INF, ("head", 0.98)) == "head"


def test_seam_key_ignores_case_and_punctuation():
    tokens, stamps = toks((" {", 1.0), ("period", 1.05), ("}", 1.1), (" next", 1.5))
    assert w.select_window_text(tokens, stamps, 1.0, INF, ("period", 0.97)) == "next"


def test_first_token_without_leading_space_and_empty_input():
    tokens, stamps = toks(("no", 0.0), (" mass", 0.3))
    assert w.select_window_text(tokens, stamps, 0.0, INF) == "no mass"
    assert w.select_window_text([], [], 0.0, INF) == ""


@pytest.mark.parametrize(
    "payload, expected",
    [
        (None, (None, None)),
        ({}, (None, None)),
        ({"keep_from_s": 0}, ((0.0, INF), None)),
        ({"keep_from_s": 1, "keep_to_s": None}, ((1.0, INF), None)),
        ({"keep_from_s": 1, "keep_to_s": 19}, ((1.0, 19.0), None)),
    ],
)
def test_parse_keep_range_accepts(payload, expected):
    assert w.parse_keep_range(payload) == expected


@pytest.mark.parametrize(
    "payload, expected",
    [
        ({}, (None, None)),
        ({"keep_from_s": 1}, (None, None)),
        ({"prev_tail_text": "head", "prev_tail_start_s": 0.96}, (("head", 0.96), None)),
    ],
)
def test_parse_prev_tail_accepts(payload, expected):
    assert w.parse_prev_tail(payload) == expected


@pytest.mark.parametrize(
    "payload",
    [
        {"prev_tail_text": "head"},
        {"prev_tail_start_s": 1.0},
        {"prev_tail_text": 3, "prev_tail_start_s": 1.0},
        {"prev_tail_text": "x" * 201, "prev_tail_start_s": 1.0},
        {"prev_tail_text": "head", "prev_tail_start_s": float("nan")},
        {"prev_tail_text": "head", "prev_tail_start_s": True},
        {"prev_tail_text": "head", "prev_tail_start_s": 10**400},
    ],
)
def test_parse_prev_tail_rejects(payload):
    tail, error = w.parse_prev_tail(payload)
    assert tail is None and error


@pytest.mark.parametrize(
    "payload",
    [
        {"keep_from_s": -1},
        {"keep_from_s": "1"},
        {"keep_from_s": True},
        {"keep_from_s": float("nan")},
        {"keep_from_s": 2, "keep_to_s": 2},
        {"keep_from_s": 2, "keep_to_s": float("inf")},
        {"keep_from_s": 0, "keep_to_s": "19"},
        {"keep_to_s": 19},
        {"keep_from_s": 10**400},
        {"keep_from_s": 0, "keep_to_s": 10**400},
    ],
)
def test_parse_keep_range_rejects(payload):
    keep, error = w.parse_keep_range(payload)
    assert keep is None and error


class _FakeRecognizer:
    """Stands in for the sherpa recognizer: returns SAMPLE for any audio and
    records the length of each decoded buffer."""

    def __init__(self):
        self.decoded_lengths = []

    def create_stream(self):
        rec = self

        class _Stream:
            def accept_waveform(self, sr, audio):
                rec.decoded_lengths.append(len(audio))

            result = SimpleNamespace(tokens=SAMPLE[0], timestamps=SAMPLE[1], text="")

        return _Stream()

    def decode_streams(self, streams):
        pass


@pytest.fixture
def fake_sherpa(monkeypatch):
    rec = _FakeRecognizer()
    monkeypatch.setattr(w, "INFERENCE_BACKEND", "sherpa")
    monkeypatch.setattr(w, "_recognizer", rec)
    monkeypatch.setattr(w, "load_model", lambda: None)
    monkeypatch.setattr(w, "load_user_vocab", lambda *a, **k: {})
    return rec


def test_windowed_transcribe_renders_only_the_owned_words(fake_sherpa, monkeypatch):
    # VAD finds speech but would trim to half the window: the window path
    # must decode the untrimmed audio (trimming shifts the timestamps).
    monkeypatch.setattr(w, "vad_filter", lambda a: a[: len(a) // 2])
    audio = np.full(16000 * 4, 0.1, dtype=np.float32)
    out = w.transcribe(audio_data=audio, keep_range=(0.0, 2.0))
    assert out["text"] == "No acute fracture.\n\n"
    assert fake_sherpa.decoded_lengths == [len(audio)]
    # The last kept unit comes back for the next window's seam dedupe.
    assert out["tail"] == {"text": "newparagraph", "start_s": 1.8}


def test_windowed_transcribe_applies_the_previous_tail(fake_sherpa, monkeypatch):
    monkeypatch.setattr(w, "vad_filter", lambda a: a)
    audio = np.full(16000 * 4, 0.1, dtype=np.float32)
    out = w.transcribe(audio_data=audio, keep_range=(0.0, INF), prev_tail=("no", 0.15))
    # "no" is dropped at the seam, and the window continues its sentence.
    assert out["text"].startswith("acute fracture")


def test_windowed_transcribe_skips_tail_and_stitching(fake_sherpa, monkeypatch):
    monkeypatch.setattr(w, "vad_filter", lambda a: a)
    monkeypatch.setattr(w, "_last_audio_tail", np.ones(1600, dtype=np.float32))
    monkeypatch.setattr(w, "_last_transcript", "pain")
    monkeypatch.setattr(w, "_is_new_transcription_session", lambda: False)
    monkeypatch.setattr(w, "stitch_transcripts", lambda *a: pytest.fail("windows must not stitch"))
    audio = np.full(16000 * 4, 0.1, dtype=np.float32)
    out = w.transcribe(audio_data=audio, keep_range=(3.0, INF))
    assert out["text"] == "Pain"
    assert fake_sherpa.decoded_lengths == [len(audio)]  # no 100 ms tail prepended


def test_windowed_transcribe_silent_window_is_empty(fake_sherpa, monkeypatch):
    monkeypatch.setattr(w, "vad_filter", lambda a: None)
    out = w.transcribe(audio_data=np.zeros(16000, dtype=np.float32), keep_range=(0.0, INF))
    assert out["text"] == ""
    assert fake_sherpa.decoded_lengths == []


def test_openvino_fallback_decodes_only_the_owned_audio(monkeypatch):
    seen = []
    monkeypatch.setattr(w, "INFERENCE_BACKEND", "openvino")
    monkeypatch.setattr(
        w, "run_inference",
        lambda a: seen.append((len(a), int(a[0]), int(a[-1]))) or {"text": "x", "confidence": 1.0, "latency_ms": 1},
    )
    # Each sample holds its own index, so the slice's offset is checked too.
    audio = np.arange(16000 * 20, dtype=np.float32)
    assert w._run_window_inference(audio, 1.0, 19.0)["text"] == "x"
    assert w._run_window_inference(audio, 1.0, INF)["text"] == "x"
    assert seen == [(16000 * 18, 16000, 16000 * 19 - 1), (16000 * 19, 16000, 16000 * 20 - 1)]


def test_audio_frame_header_carries_the_keep_range(monkeypatch):
    calls = []
    monkeypatch.setattr(w, "_read_exact", lambda n: b"x" * n)
    monkeypatch.setattr(w, "preprocess_audio", lambda wav_bytes: np.zeros(10, dtype=np.float32))
    monkeypatch.setattr(w, "transcribe", lambda **kw: calls.append(kw) or {"text": ""})
    w._handle_audio_frame_request({"bytes": 4, "payload": {"keep_from_s": 1, "keep_to_s": 19}})
    w._handle_audio_frame_request({"bytes": 4})
    w._handle_audio_frame_request({"bytes": 4, "payload": {
        "keep_from_s": 1, "keep_to_s": 19, "prev_tail_text": "head", "prev_tail_start_s": 0.96}})
    assert calls[0]["keep_range"] == (1.0, 19.0)
    assert calls[0]["prev_tail"] is None
    assert calls[1]["keep_range"] is None
    assert calls[2]["prev_tail"] == ("head", 0.96)


def test_bad_keep_range_is_rejected_after_the_frame_is_consumed(monkeypatch):
    consumed = []
    monkeypatch.setattr(w, "_read_exact", lambda n: consumed.append(n) or b"x" * n)
    out = w._handle_audio_frame_request({"bytes": 4, "payload": {"keep_from_s": -3}})
    assert consumed == [4]
    assert out["code"] == "INVALID_REQUEST_FORMAT"


@pytest.mark.parametrize(
    "prev_tail, expected",
    [
        (None, True),
        (("", 1.0), True),
        (("period", 0.9), True),
        (("questionmark", 0.9), True),
        (("newparagraph", 0.9), True),
        (("newline", 0.9), True),
        (("fracture", 0.9), False),
        (("comma", 0.9), False),
    ],
)
def test_window_starts_sentence(prev_tail, expected):
    assert w.window_starts_sentence(prev_tail) is expected


def test_a_window_continuing_a_sentence_is_not_capitalised(fake_sherpa, monkeypatch):
    monkeypatch.setattr(w, "vad_filter", lambda a: a)
    audio = np.full(16000 * 4, 0.1, dtype=np.float32)
    continuing = w.transcribe(audio_data=audio, keep_range=(0.0, INF), prev_tail=("mild", 9.0))
    assert continuing["text"].startswith("no acute fracture.")
    after_period = w.transcribe(audio_data=audio, keep_range=(0.0, INF), prev_tail=("period", 9.0))
    assert after_period["text"].startswith("No acute fracture.")
