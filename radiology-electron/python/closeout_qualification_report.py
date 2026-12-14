"""Compare independently captured synthetic qualification rows with the reviewed baseline."""
import argparse
import json
from pathlib import Path

from closeout_worker_capture import CORPUS, FIXTURES, digest, text_errors, write_json

LIMIT = 512 * 1024
BASELINE = FIXTURES / "observed-baseline.json"


def read_json(path, limit=LIMIT):
    if not 0 < path.stat().st_size <= limit:
        raise ValueError(f"invalid artifact size: {path.name}")
    return json.loads(path.read_bytes())


def compare(expected, observed):
    if expected["corpus_sha256"] != observed["corpus_sha256"]:
        raise ValueError("baseline is bound to a different corpus")
    if expected["case_errors"].keys() != observed["case_errors"].keys():
        raise ValueError("baseline and capture did not have identical case coverage")
    changes = []
    for key, row in observed["case_errors"].items():
        prior = expected["case_errors"][key]
        if prior["case_sha256"] != row["case_sha256"]:
            raise ValueError(f"baseline case identity drift: {key}")
        introduced = sorted(set(row["errors"]) - set(prior["errors"]))
        if introduced:
            changes.append({"row": key, "introduced": introduced})
    return changes


def assess(artifacts, *, inventory=False):
    corpus = read_json(CORPUS)
    cases = {case["case_id"]: case for case in corpus["evaluation_cases"]}
    direct = read_json(artifacts / "worker.endpoint.json")
    electron = read_json(artifacts / "electron.receipt.json")
    if direct["run_id"] != electron["run_id"]:
        raise ValueError("cross-run qualification evidence")
    workers = direct["rows"]
    native_rows = {row["case_id"]: row for row in electron["case_rows"]}
    if set(native_rows) != set(cases) or len(native_rows) != len(electron["case_rows"]):
        raise ValueError("native qualify corpus is incomplete")
    observed = {}
    for key, case in cases.items():
        worker = workers[key]["baseline"]
        native = native_rows[key]
        if worker["case_sha256"] != case["case_sha256"] or native["case_sha256"] != case["case_sha256"]:
            raise ValueError(f"qualification case identity mismatch: {key}")
        observed[f"worker/{key}"] = {"case_sha256": case["case_sha256"], "errors": worker["errors"]}
        observed[f"electron/{key}"] = {"case_sha256": case["case_sha256"],
                                      "errors": text_errors(case, native["editor_text"])}
    result = {"schema": 1, "corpus_sha256": digest(CORPUS), "case_errors": observed}
    if inventory:
        write_json(artifacts, "baseline-inventory.json", result)
        print(f"Inventory only: {len(observed)} bounded case/path rows; no qualification verdict.")
        return
    expected = read_json(BASELINE)
    changes = compare(expected, result)
    report = {**result, "run_id": direct["run_id"], "baseline_sha256": digest(BASELINE),
              "new_regressions": changes, "baseline_cases": len(expected["case_errors"]),
              "candidate_comparisons": direct["comparisons"], "retained_default": "baseline",
              "passed": not changes}
    write_json(artifacts, "qualification-summary.json", report)
    if changes:
        raise ValueError(f"{len(changes)} unreviewed case/path regression(s): " +
                         ", ".join(change["row"] for change in changes))
    print(f"Qualified {len(observed)} case/path rows against the reviewed baseline, with no newly classified errors.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--artifact-root", type=Path, required=True)
    parser.add_argument("--inventory", action="store_true", help="write measurements without issuing a passing qualification")
    args = parser.parse_args()
    assess(args.artifact_root.resolve(strict=True), inventory=args.inventory)
