"""Regression tests for medical_spell_correct batching (omsat issue #15 review).

Pins the lookup_compound batching contract: digit-free phrases batch
contiguous eligible runs through lookup_compound in one call, digit
phrases fall back to per-word lookup, exact (distance-0) vocabulary hits
are preserved, and a re-segmentation mismatch falls back per-word.
"""

import atexit
import io
import os
import shutil
import sys
import tempfile
from pathlib import Path
from unittest.mock import MagicMock

sys.path.insert(0, str(Path(__file__).parent))

# inference_worker resolves app_data_dir from ELECTRON_USER_DATA_PATH at
# import time. Under pytest the conftest supplies that binding; create a
# throwaway base ONLY when this module is the first importer and no caller
# supplied one, and remove it at interpreter exit so nothing leaks either way.
if "ELECTRON_USER_DATA_PATH" not in os.environ:
    _OWN_SPELL_BASE = tempfile.mkdtemp(prefix="omsat-spell-")
    os.environ["ELECTRON_USER_DATA_PATH"] = _OWN_SPELL_BASE
    atexit.register(shutil.rmtree, _OWN_SPELL_BASE, ignore_errors=True)

# symspellpy is an optional runtime dependency; medical_spell_correct imports
# Verbosity from it inside its try block. Stub it when absent so the unit test
# exercises the batching logic with a recorded fake checker (same technique as
# the issue-tracer acceptance drivers).
if "symspellpy" not in sys.modules:
    try:  # pragma: no cover - environment-dependent
        import symspellpy  # noqa: F401
    except ImportError:
        stub = type(sys)("symspellpy")

        class _Verbosity:
            CLOSEST = 0

        class _SymSpell:  # pragma: no cover - never constructed in tests
            def __init__(self, *args, **kwargs):
                raise RuntimeError("stub SymSpell is not constructible")

        stub.Verbosity = _Verbosity
        stub.SymSpell = _SymSpell
        sys.modules["symspellpy"] = stub

import inference_worker as iw


def _make_checker(compound_result=None, compound_raises=False, lookup_map=None):
    """A recorded fake SymSpell checker.

    lookup(word, ...) returns lookup_map.get(word, []) (empty = exact hit).
    lookup_compound(phrase, ...) returns [compound_result] or raises.
    """

    class _Suggest:
        def __init__(self, term, distance):
            self.term = term
            self.distance = distance

    checker = MagicMock()
    checker._suggest = _Suggest
    calls = {"lookup": [], "compound": []}

    def _lookup(word, *args, **kwargs):
        calls["lookup"].append(word)
        hits = (lookup_map or {}).get(word)
        if hits is None:
            return []
        return [_Suggest(term, distance) for term, distance in hits]

    def _compound(phrase, *args, **kwargs):
        calls["compound"].append(phrase)
        if compound_raises:
            raise RuntimeError("compound unavailable")
        if compound_result is None:
            return []
        return [_Suggest(*compound_result)]

    checker.lookup = MagicMock(side_effect=_lookup)
    checker.lookup_compound = MagicMock(side_effect=_compound)
    checker._calls = calls
    return checker


def _run(checker, text):
    with patch_symspell(checker):
        return iw.medical_spell_correct(text)


def patch_symspell(checker):
    """Point the module's lazy SymSpell singleton at the recorded fake.

    Restore the PREVIOUS sentinel on exit rather than hardcoding a value:
    None means "not-yet-loaded" (a next call would retry the real load) and
    False is the production load-FAILED sentinel (inference_worker.py:2852) —
    clobbering False back to None would misstate a failed load as fresh.
    """

    class _Ctx:
        def __enter__(self):
            self._prev = iw._symspell
            iw._symspell = checker
            return self

        def __exit__(self, *exc):
            iw._symspell = self._prev
            return False

    return _Ctx()


class TestSpellBatching:
    """Issue #15 review: the batching contract, end to end."""

    def test_digit_free_phrase_batches_via_lookup_compound(self):
        checker = _make_checker(
            compound_result=("chest pain elevated", 1),
            lookup_map={"paain": [("pain", 1)]},
        )
        out = _run(checker, "chest paain elevated")
        assert checker._calls["compound"] == ["chest paain elevated"]
        # The compound result is re-split and spliced back per token.
        assert out == "chest pain elevated"

    def test_digit_phrase_falls_back_to_per_word(self):
        checker = _make_checker(
            compound_result=("should not be called", 1),
            lookup_map={"paain": [("pain", 1)]},
        )
        out = _run(checker, "chest paain 120/80 elevated")
        assert checker._calls["compound"] == [], "digit phrase must not batch"
        # per-word path still corrects eligible misspells
        assert out == "chest pain 120/80 elevated", out

    def test_exact_vocab_hit_preserved_via_compound(self):
        checker = _make_checker(compound_result=("chest pain", 0))
        out = _run(checker, "chest pain")
        # distance-0 compound result: tokens pass through unchanged
        assert out == "chest pain"
        # ineligible tokens still pass through verbatim
        checker2 = _make_checker(compound_result=("MRI paain", 0))
        out2 = _run(checker2, "MRI paain")
        assert out2 == "MRI paain"

    def test_resegmentation_mismatch_falls_back_per_word(self):
        # lookup_compound returns a DIFFERENT token count -> per-word fallback
        checker = _make_checker(compound_result=("one merged token", 1))
        out = _run(checker, "chest paain")
        assert checker._calls["compound"] == ["chest paain"]
        assert out == "chest paain" or out == "chest pain", out

    def test_compound_failure_falls_back_per_word(self):
        checker = _make_checker(
            compound_raises=True,
            lookup_map={"paain": [("pain", 1)]},
        )
        out = _run(checker, "chest paain")
        assert out == "chest pain", out

    def test_single_eligible_word_run_still_batches(self):
        checker = _make_checker(
            compound_result=("pain", 1),
            lookup_map={"paain": [("pain", 1)]},
        )
        # "MRI" is ineligible (all-caps) -> breaks the run; "paain" batches alone
        out = _run(checker, "MRI paain")
        assert checker._calls["compound"] == ["paain"], checker._calls
        assert out == "MRI pain", out

    def test_run_flushed_exactly_once_across_ineligible_boundary(self):
        checker = _make_checker(compound_result=("chest pain", 1))
        out = _run(checker, "chest paain 120/80 chest paain")
        # digit phrase: everything per-word, and no run may be flushed twice
        assert out.count("chest") == 2, out
        assert "chest chest" not in out and "paain paain" not in out, out


if __name__ == "__main__":
    raise SystemExit("Run with pytest: python -m pytest test_spell_correct.py -q")
