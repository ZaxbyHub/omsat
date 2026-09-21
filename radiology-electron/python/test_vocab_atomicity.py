"""Vocabulary write-path atomicity contract (issue #14 AC3/AC6).

Static contract on the Electron main-process vocabulary mutation (the
user_vocab.json write path in src/main/index.ts today, or src/main/
vocabulary.ts once the store is extracted), plus a real-file simulation
of the tmp+rename guarantee. The Python worker caches user_vocab by mtime
(inference_worker.load_user_vocab), so a partially-written FINAL file is
read mid-write by the worker - the write path must stage to a .tmp
sibling and rename, and must notify the worker only after the rename.

Run: python -m pytest python/test_vocab_atomicity.py -q
(from the radiology-electron directory)
"""

from __future__ import annotations

import json
import os
import re
from pathlib import Path

import pytest

ELECTRON_DIR = Path(__file__).resolve().parent.parent
INDEX_SOURCE = ELECTRON_DIR / "src" / "main" / "index.ts"
VOCAB_MODULE = ELECTRON_DIR / "src" / "main" / "vocabulary.ts"

# A write whose first argument is the FINAL vocab path variable (bare or
# via options./this.) is a non-atomic direct write. Template staging such
# as writeFileSync(`${vocabPath}.tmp`, ...) does not match.
FINAL_WRITE_RE = re.compile(r"writeFileSync\(\s*(?:options\s*\.\s*|this\s*\.\s*)?vocabPath\b")

# The rename seam: either the synchronous node:fs call or the injected
# dependency name pinned by the vitest runtime contract (renameFile).
RENAME_RE = re.compile(r"renameSync\s*\(|renameFile\s*\(|\brename\s*\(")

# The worker-notification seam: the index.ts helper today, or the
# notifyWorker dependency the extracted store receives.
NOTIFY_RE = re.compile(
    r"notifyPythonWorkerVocabChanged|notifyWorker\s*\(|deps\s*\.\s*notifyWorker|options\s*\.\s*notifyWorker"
)


def _index_source() -> str:
    return INDEX_SOURCE.read_text(encoding="utf-8")


def _vocab_module_source() -> str | None:
    if VOCAB_MODULE.exists():
        return VOCAB_MODULE.read_text(encoding="utf-8")
    return None


def _index_vocab_region(index: str) -> str:
    """The handleVocabulary function body in index.ts (pre-extraction home
    of the add/delete write path)."""
    match = re.search(r"function\s+handleVocabulary\b[\s\S]*?\n\}", index, re.M)
    assert match is not None, (
        "handleVocabulary function not found in src/main/index.ts and "
        "src/main/vocabulary.ts does not exist - where does the vocab write live?"
    )
    return match.group(0)


def _primary_vocab_source() -> tuple[str, str]:
    """(label, text) of the source owning the vocab write path: the
    extracted module if present, else the index.ts vocab handler region."""
    vocab_module = _vocab_module_source()
    if vocab_module is not None:
        return ("src/main/vocabulary.ts", vocab_module)
    return ("src/main/index.ts (handleVocabulary)", _index_vocab_region(_index_source()))


def test_vocab_write_targets_tmp_not_final_path() -> None:
    """(a) No direct writeFileSync(<final vocab path>, ...) anywhere: the
    final write must be staged to a .tmp sibling and renamed (issue #14)."""
    sources: list[tuple[str, str]] = [("src/main/index.ts", _index_source())]
    vocab_module = _vocab_module_source()
    if vocab_module is not None:
        sources.append(("src/main/vocabulary.ts", vocab_module))
    for label, text in sources:
        match = FINAL_WRITE_RE.search(text)
        assert match is None, (
            f"{label} writes the vocabulary directly to the final path at "
            f"{match!r}: stage to a .tmp sibling and rename instead"
        )


def test_vocab_mutation_uses_tmp_plus_rename() -> None:
    """(b) A tmp+rename sequence exists in the vocab write path."""
    label, text = _primary_vocab_source()
    assert re.search(r"\.tmp", text), (
        f"{label}: no .tmp staged file in the vocabulary write path "
        "(write must target a .tmp sibling of user_vocab.json)"
    )
    assert RENAME_RE.search(text), (
        f"{label}: no rename of the staged .tmp file onto the final path"
    )


def test_notify_comes_after_rename_and_index_wires_notify_through() -> None:
    """(c) The worker notification happens after the rename in program
    order; if the write path moved into vocabulary.ts, index.ts must wire
    the notify helper through to the store."""
    label, text = _primary_vocab_source()

    rename = RENAME_RE.search(text)
    assert rename is not None, f"{label}: no rename found to order the notify against"

    notify = NOTIFY_RE.search(text)
    assert notify is not None, (
        f"{label}: no worker-notification call (notifyPythonWorkerVocabChanged / notifyWorker) found"
    )
    assert notify.start() > rename.start(), (
        f"{label}: the worker is notified at offset {notify.start()} BEFORE the "
        f"rename at offset {rename.start()}; order must be write tmp -> rename "
        "-> update cache -> notify"
    )

    if _vocab_module_source() is not None:
        index = _index_source()
        assert "createVocabularyStore(" in index, (
            "src/main/vocabulary.ts exists but src/main/index.ts never creates the store"
        )
        assert "notifyPythonWorkerVocabChanged" in index, (
            "src/main/index.ts must wire notifyPythonWorkerVocabChanged through to the store"
        )


def test_no_partial_file_after_interrupt(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """(d) Real-file simulation: a direct write that dies mid-write leaves
    partial bytes at the final path; the tmp+rename pattern never leaves
    partial content there - not when the writer dies before the rename,
    and not when the rename itself fails."""
    final_path = tmp_path / "user_vocab.json"
    original = json.dumps(
        {"version": "1.0", "corrections": {"cadiac": "cardiac"}}, indent=2
    )
    next_vocab = json.dumps(
        {
            "version": "1.0",
            "corrections": {"cadiac": "cardiac", "bradicardia": "bradycardia"},
        },
        indent=2,
    )
    final_path.write_text(original, encoding="utf-8")

    # The forbidden pattern: a direct write to the final path, writer dies
    # mid-write -> truncated JSON survives at the final path.
    with open(final_path, "w", encoding="utf-8") as handle:
        handle.write(next_vocab[: len(next_vocab) // 2])  # "crash" here
    partial = final_path.read_text(encoding="utf-8")
    assert partial != original
    with pytest.raises(json.JSONDecodeError):
        json.loads(partial)

    # Restore the pristine original for the tmp+rename scenarios.
    final_path.write_text(original, encoding="utf-8")

    # tmp+rename, writer dies AFTER staging the tmp but BEFORE renaming:
    # the final path still holds the complete original.
    tmp_sibling = tmp_path / "user_vocab.json.tmp"
    tmp_sibling.write_text(next_vocab, encoding="utf-8")  # "crash" here
    survived = json.loads(final_path.read_text(encoding="utf-8"))
    assert survived["corrections"]["cadiac"] == "cardiac"
    assert "bradicardia" not in survived["corrections"]

    # tmp+rename, the rename itself fails: original bytes intact at the
    # final path, and the full next content is still only in the tmp.
    # (os.replace models node:fs renameSync's replace-existing semantics.)
    def exploding_rename(src: str, dst: str) -> None:
        raise OSError("simulated crash between write and rename")

    monkeypatch.setattr(os, "replace", exploding_rename)
    with pytest.raises(OSError):
        os.replace(str(tmp_sibling), str(final_path))
    monkeypatch.undo()
    assert final_path.read_text(encoding="utf-8") == original
    assert tmp_sibling.read_text(encoding="utf-8") == next_vocab

    # The completed tmp+rename lands the FULL next content atomically.
    os.replace(str(tmp_sibling), str(final_path))
    landed = json.loads(final_path.read_text(encoding="utf-8"))
    assert landed["corrections"]["bradicardia"] == "bradycardia"
    assert not tmp_sibling.exists()
