"""Wired guardrail for the issue-15 global-state-wiring defect class.

The static scanner in check_global_state_wiring.py was manual-only (issue
#21 F-042: zero callers). This test wires it into the suite: every pytest
run re-scans inference_worker.py for module-level names assigned inside a
function without a matching ``global`` declaration (and actually read there,
which is the scanner's own detection rule).
"""

from pathlib import Path

from check_global_state_wiring import TARGET, find_findings


def test_no_findings():
    findings = find_findings(Path(TARGET))
    assert findings == [], (
        "global-state wiring regressions in inference_worker.py: "
        + "; ".join(str(f) for f in findings)
    )
