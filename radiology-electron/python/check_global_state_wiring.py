"""Static guardrail for the issue-#15 defect class (global-state wiring).

Defect class: a function assigns a module-level name without declaring
``global`` for it. Python then treats the name as function-local for the whole
body, so an earlier read raises UnboundLocalError (the _cleanup_on_exit crash)
and every later statement in that function silently never runs.

Run:  python radiology-electron/python/check_global_state_wiring.py
Exit 0 = no findings, exit 1 = findings printed.

This is the runnable rung of the guardrail (the repo has no CI workflows yet);
the regression family in test_worker_exit.py pins the behavioral side.
"""

import ast
import sys
from pathlib import Path

TARGET = Path(__file__).parent / "inference_worker.py"


def module_level_names(tree):
    names = set()
    for node in tree.body:
        if isinstance(node, (ast.Assign, ast.AnnAssign)):
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            for target in targets:
                if isinstance(target, ast.Name):
                    names.add(target.id)
                elif isinstance(target, ast.Tuple):
                    names.update(
                        e.id for e in target.elts if isinstance(e, ast.Name)
                    )
    return names


def declared_globals(func):
    names = set()
    for node in ast.walk(func):
        if isinstance(node, ast.Global):
            names.update(node.names)
    return names


def find_findings(path):
    tree = ast.parse(path.read_text(encoding="utf-8"))
    globals_at_module = module_level_names(tree)
    findings = []
    for node in ast.walk(tree):
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        declared = declared_globals(node)
        assigned = set()
        for sub in ast.walk(node):
            # Only BARE-NAME assignments rebind the local/global binding and
            # need `global`. Subscript/attribute writes (`d[k] = v`) mutate the
            # referenced object and are correct without a declaration.
            if isinstance(sub, ast.Assign):
                for target in sub.targets:
                    if isinstance(target, ast.Name):
                        assigned.add(target.id)
            elif isinstance(sub, ast.AugAssign) and isinstance(sub.target, ast.Name):
                assigned.add(sub.target.id)
        # A name both assigned and read before assignment is the crash shape;
        # assignment alone (shadowing) is the milder shape of the same class.
        # We flag assignment-to-module-global without `global` — reading it
        # later in the same function is the live failure mode.
        for name in sorted(assigned & globals_at_module - declared):
            if any(
                isinstance(sub, ast.Name)
                and isinstance(sub.ctx, ast.Load)
                and sub.id == name
                for sub in ast.walk(node)
            ):
                findings.append(
                    f"{path.name}:{node.lineno} function {node.name}() reads and "
                    f"assigns module global '{name}' without 'global {name}'"
                )
    return findings


def main():
    target = Path(sys.argv[1]) if len(sys.argv) > 1 else TARGET
    findings = find_findings(target)
    for finding in findings:
        print(f"FINDING: {finding}")
    print(f"global-state-wiring: {'FAIL' if findings else 'OK'} ({len(findings)} findings)")
    return 1 if findings else 0


if __name__ == "__main__":
    raise SystemExit(main())
