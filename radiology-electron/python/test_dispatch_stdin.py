"""Dispatch-loop protocol coverage (issue #11).

The worker's stdin dispatch loop is a mechanical wrapper around
`validate_transcription_request` + `handle_transcribe_request` /
`handle_reload_vocab_request` / etc. The behavioral contracts of those
functions are exercised by `test_task_4_3b_contract.py` and
`test_e2e_transcribe.py`; this test pins the PROTOCOL MAPPING that those
tests cannot exercise (which `except` branch emits which `code` in the
JSON response printed to stdout).

Approach: a static-source test that asserts the dispatch loop
(`inference_worker.py` around the message loop in `def main():`) contains
the required exception-handling blocks. A live-stdin subprocess test
would require the full sherpa model + soundfile to be installed and the
worker to reach the dispatch loop after the startup dependency check;
this host does not have them (see IMPORT_FAILED banner), so a live
subprocess test cannot reach the loop. Static-source coverage is the
right rung for this environment and pins the same surface.
"""

import re
import unittest
from pathlib import Path

_WORKER = Path(__file__).parent / "inference_worker.py"


class _DispatchLoopProtocolTest(unittest.TestCase):
    """Static-source assertions about the dispatch loop's protocol mapping."""

    @classmethod
    def setUpClass(cls):
        cls._source = _WORKER.read_text(encoding="utf-8")

    def _main_block(self):
        """Return the body of `def main():` in inference_worker.py."""
        start = self._source.find("def main()")
        self.assertNotEqual(start, -1, "def main(): not found in worker source")
        # Find next top-level definition to bound the block.
        tail = self._source.find("\ndef ", start + 1)
        if tail == -1:
            tail = len(self._source)
        return self._source[start:tail]

    def test_dispatch_loop_catches_transcription_path_outside_sandbox_first(self):
        """The dispatch loop must catch TranscriptionPathOutsideSandbox BEFORE
        the generic ValueError catch so it emits code=PATH_OUTSIDE_SANDBOX (not
        code=INVALID_REQUEST_FORMAT) for sandbox escapes."""
        block = self._main_block()
        # The two except clauses appear in this order (sandbox first, then ValueError).
        sandbox_idx = block.find("TranscriptionPathOutsideSandbox")
        valueerror_idx = block.find("except ValueError", sandbox_idx if sandbox_idx >= 0 else 0)
        self.assertNotEqual(sandbox_idx, -1, "TranscriptionPathOutsideSandbox not caught in main()")
        self.assertNotEqual(valueerror_idx, -1, "ValueError not caught in main()")
        self.assertLess(sandbox_idx, valueerror_idx,
                        "sandbox catch must come BEFORE generic ValueError catch")
        # The sandbox response payload uses code=PATH_OUTSIDE_SANDBOX.
        sandbox_window = block[sandbox_idx: valueerror_idx]
        self.assertIn("PATH_OUTSIDE_SANDBOX", sandbox_window,
                      "sandbox catch must emit code=PATH_OUTSIDE_SANDBOX")
        # The generic ValueError catch uses code=INVALID_REQUEST_FORMAT.
        ve_window = block[valueerror_idx: valueerror_idx + 400]
        self.assertIn("INVALID_REQUEST_FORMAT", ve_window,
                      "generic ValueError catch must emit code=INVALID_REQUEST_FORMAT")

    def test_dispatch_loop_catches_oserror_and_runtimeerror(self):
        """The dispatch loop must catch (OSError, RuntimeError) alongside
        TranscriptionPathOutsideSandbox so symlink loops on Python 3.10-3.12
        surface PATH_OUTSIDE_SANDBOX, not FATAL_ERROR."""
        block = self._main_block()
        # Find the line where sandbox is caught and assert the tuple includes
        # OSError and RuntimeError.
        m = re.search(r"except\s*\([^)]*TranscriptionPathOutsideSandbox[^)]*\)\s*as\s*e", block)
        self.assertIsNotNone(m, "transcribe validation except clause not found")
        clause = m.group(0)
        self.assertIn("OSError", clause, "OSError must be in the sandbox-catch tuple")
        self.assertIn("RuntimeError", clause, "RuntimeError must be in the sandbox-catch tuple")

    def test_dispatch_loop_emits_json_with_flush(self):
        """Every dispatch-loop response must be JSON-dumped with flush=True so
        the renderer gets the response without buffering across the pipe.
        Issue #39 (F-030): every loop envelope write now goes through
        _print_envelope_safely (which can never raise on a broken pipe), so
        pin the helper CALLS in the loop body and the flush contract inside
        the helper itself — a regression in either place loses flushing for
        every loop write, which is exactly what this test guards."""
        import ast

        block = self._main_block()
        # Find the binary stdin loop and isolate its body. Protocol v2 (issue
        # #12) reads sys.stdin.buffer exclusively — text/binary mixing on the
        # same fd desyncs — so the loop header is the binary form now.
        loop_idx = block.find("for line in sys.stdin.buffer:")
        self.assertNotEqual(loop_idx, -1, "binary stdin message loop not found in main()")
        # Take everything from the loop start to the end of the function block.
        loop_body = block[loop_idx:]
        tree = ast.parse(loop_body)
        # Every _print_envelope_safely(...) call inside the loop body.
        response_prints = [
            n for n in ast.walk(tree)
            if isinstance(n, ast.Call)
            and getattr(n.func, "id", None) == "_print_envelope_safely"
        ]
        self.assertGreaterEqual(
            len(response_prints), 3,
            f"dispatch loop has fewer than 3 _print_envelope_safely calls: {len(response_prints)}")
        # Issue #39 (impl-review r1, finding 3): the loop body must contain
        # ZERO bare print calls — every write goes through the safe helper
        # (an unguarded print inside an except arm is the F-030 defect class).
        bare_prints = [
            n for n in ast.walk(tree)
            if isinstance(n, ast.Call) and getattr(n.func, "id", None) == "print"
        ]
        self.assertEqual(
            bare_prints, [],
            "bare print() calls in the dispatch loop bypass _print_envelope_safely")
        # The flush contract lives in the helper now: its own print must pass
        # flush=True.
        import inference_worker as _iw
        with open(_iw.__file__, encoding="utf-8") as fh:
            module_tree = ast.parse(fh.read())
        helper_def = next(
            n for n in module_tree.body
            if isinstance(n, ast.FunctionDef) and n.name == "_print_envelope_safely"
        )
        helper_prints = [
            n for n in ast.walk(helper_def)
            if isinstance(n, ast.Call) and getattr(n.func, "id", None) == "print"
        ]
        self.assertGreaterEqual(
            len(helper_prints), 1,
            "_print_envelope_safely no longer prints")
        missing = []
        for call in helper_prints:
            kw_names = {kw.arg for kw in call.keywords}
            if "flush" not in kw_names:
                missing.append(ast.dump(call))
        self.assertEqual(missing, [],
                         f"the helper print calls lack flush=True: {missing}")


if __name__ == "__main__":
    unittest.main()
