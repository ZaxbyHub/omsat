"""Regression tests for the abbreviations mtime cache (omsat issue #15).

Historical defect: load_abbreviations() re-opened and re-parsed
abbreviations.json on every transcription request. It now mirrors the
load_user_vocab mtime-keyed cache and is invalidated by reload_vocab.
"""

import json
import os
import sys
from pathlib import Path
from unittest.mock import patch

import pytest

sys.path.insert(0, str(Path(__file__).parent))

ABBREVS = {"hpi": "history of present illness", "cc": "chief complaint"}


@pytest.fixture
def iw(tmp_path_factory):
    """Import the worker module.

    Under pytest the conftest binds ELECTRON_USER_DATA_PATH before the first
    import; the guarded tmp_path_factory fallback keeps the fixture
    self-contained without eagerly creating (and leaking) a temp dir on the
    setdefault-hit path.
    """
    if "ELECTRON_USER_DATA_PATH" not in os.environ:
        os.environ["ELECTRON_USER_DATA_PATH"] = str(
            tmp_path_factory.mktemp("omsat-abbrev-")
        )
    import inference_worker as worker

    yield worker


@pytest.fixture
def abbrev_file(iw, tmp_path):
    """A abbreviations.json plus a module state pointing at it."""
    path = tmp_path / "abbreviations.json"
    path.write_text(json.dumps(ABBREVS), encoding="utf-8")
    with patch.object(iw, "ABBREV_PATH", path):
        iw._abbreviations_cache = None
        iw._abbreviations_mtime = 0.0
        iw._abbreviations_size = -1
        yield path
    iw._abbreviations_cache = None
    iw._abbreviations_mtime = 0.0
    iw._abbreviations_size = -1


class TestAbbreviationsCache:
    """AC8 (issue #15): second same-mtime read hits the cache."""

    def test_second_read_hits_mtime_cache(self, iw, abbrev_file):
        first = iw.load_abbreviations()
        assert first == ABBREVS
        with patch("builtins.open", wraps=open) as open_spy:
            second = iw.load_abbreviations()
        assert second == ABBREVS
        # The cached second read must not re-open the file. (builtins.open is
        # also used elsewhere during the run — assert the abbreviations path
        # was never opened again.)
        opened_paths = [str(c.args[0]) for c in open_spy.call_args_list if c.args]
        assert not any(str(abbrev_file) == p for p in opened_paths), (
            f"second load_abbreviations() re-opened {abbrev_file}; "
            f"mtime cache is not effective (opened: {opened_paths})"
        )

    def test_mtime_change_triggers_reload(self, iw, abbrev_file):
        iw.load_abbreviations()
        # Force a new mtime (whole-second granularity on some filesystems).
        st = abbrev_file.stat()
        future = st.st_atime + 10, st.st_mtime + 10
        os.utime(abbrev_file, future)
        abbrev_file.write_text(json.dumps({"new": "term"}), encoding="utf-8")
        reloaded = iw.load_abbreviations()
        assert reloaded == {"new": "term"}

    def test_same_mtime_different_size_triggers_reload(self, iw, abbrev_file):
        """Issue design 5: the cache is mtime+SIZE keyed — a replacement file
        that keeps the mtime but changes size must not be served stale."""
        # Pin the mtime to a whole second: exact round-trip through os.utime
        # on Windows (fractional st_mtime values lose precision in utime).
        st = abbrev_file.stat()
        pinned = float(int(st.st_mtime))
        os.utime(abbrev_file, (pinned, pinned))
        assert abbrev_file.stat().st_mtime == pinned
        original_size = abbrev_file.stat().st_size
        first = iw.load_abbreviations()
        assert first == ABBREVS
        # Same pinned mtime, different content (different size).
        abbrev_file.write_text(json.dumps({"swapped": "content here"}), encoding="utf-8")
        os.utime(abbrev_file, (pinned, pinned))
        st2 = abbrev_file.stat()
        assert st2.st_mtime == pinned, "mtime pin failed (cannot test size key)"
        assert st2.st_size != original_size
        reloaded = iw.load_abbreviations()
        assert reloaded == {"swapped": "content here"}, (
            "stale abbreviations served after a same-mtime, different-size replacement"
        )

    def test_reload_vocab_invalidates_abbreviations(self, iw, abbrev_file):
        iw.load_abbreviations()
        with patch.object(
            iw, "load_user_vocab", return_value={}
        ):
            result = iw.handle_reload_vocab_request()
        assert result == {"status": "ok", "vocab_count": 0}
        # Cache was invalidated: the next load must re-open the file (with
        # the mtime unchanged), proving invalidation rather than mtime expiry.
        with patch("builtins.open", wraps=open) as open_spy:
            iw.load_abbreviations()
        opened_paths = [str(c.args[0]) for c in open_spy.call_args_list if c.args]
        assert str(abbrev_file) in opened_paths, (
            "reload_vocab did not invalidate the abbreviations cache"
        )

    def test_missing_file_returns_empty_dict(self, iw, tmp_path):
        with patch.object(iw, "ABBREV_PATH", tmp_path / "absent.json"):
            iw._abbreviations_cache = None
            iw._abbreviations_mtime = 0.0
            assert iw.load_abbreviations() == {}


if __name__ == "__main__":
    raise SystemExit("Run with pytest: python -m pytest test_abbrev_cache.py -q")
