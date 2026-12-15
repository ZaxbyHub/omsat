"""Exercise the real installer fallback with a controlled monotonic clock."""

from unittest.mock import Mock

import pytest

from test_runtime_payload import _assert_rolled_back, _tree, packed, rp  # noqa: F401


@pytest.mark.parametrize("expire", [False, True], ids=["before-deadline", "after-deadline"])
def test_fallback_deadline(packed, monkeypatch, capsys, expire):
    root, files, _ = packed
    original = _tree(root)
    wrote_payload_before_expiry = False

    def monotonic():
        nonlocal wrote_payload_before_expiry
        # Advance only after real extraction has written bytes. The first
        # deadline check therefore cannot accidentally test an empty rollback.
        if expire and any(
            (root / name).is_file() and (root / name).stat().st_size > 0 for name in files
        ):
            wrote_payload_before_expiry = True
        return 102.0 if wrote_payload_before_expiry else 100.0

    clock = Mock(wraps=rp.time)
    clock.monotonic.side_effect = monotonic
    monkeypatch.setattr(rp, "time", clock)
    spawn = Mock(side_effect=OSError("process creation blocked"))

    result = rp.unpack(str(root), jobs=2, timeout=1, spawn=spawn)

    spawn.assert_called_once()
    output = capsys.readouterr()
    diagnostics = output.out + output.err
    assert "extracting its shards in-process" in diagnostics
    assert not (root / rp.STATUS_DIR).exists()
    if expire:
        assert wrote_payload_before_expiry
        assert "deadline passed (unpack timeout)" in diagnostics
        assert result == rp.EXIT_FAILED
        _assert_rolled_back(root, files)
        assert {name: (root / name).read_bytes() for name in original} == original
    else:
        assert result == rp.EXIT_OK
        assert (root / rp.INSTALLED_MANIFEST).is_file()
        assert {name: (root / name).read_bytes() for name in files} == files
        preserved = {name: data for name, data in original.items() if name != rp.ARCHIVE_NAME}
        assert {name: (root / name).read_bytes() for name in preserved} == preserved
