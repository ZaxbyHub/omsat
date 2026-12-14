"""Compare independently captured synthetic qualification rows with the reviewed baseline."""
import argparse
import json
from pathlib import Path

from closeout_model_gate import qualify
from closeout_worker_capture import CORPUS, FIXTURES, digest, report_case, smoke, text_errors, write_json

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


def bound_worker_baseline(case, reported, captured):
    windows = reported["windows"]
    expected = smoke.schedule_windows(case["samples"])
    actual = [(row["first"], row["end"], row["keep_from_s"], row["keep_to_s"]) for row in windows]
    if (actual != expected
            or [row["text"] for row in windows] != captured["processed_window_texts"]
            or [row["raw_text"] for row in windows] != captured["raw_window_texts"]):
        raise ValueError("endpoint baseline differs from verified worker capture")
    computed = report_case(case, windows, 0, "baseline")
    if computed["errors"] != reported["errors"]:
        raise ValueError("endpoint baseline error classifications differ from captured text")
    return computed["errors"]


def assess(artifacts, *, inventory=False):
    corpus = read_json(CORPUS)
    cases = {case["case_id"]: case for case in corpus["evaluation_cases"]}
    worker_receipt = read_json(artifacts / "worker.receipt.json", 65_536)
    endpoint_path = artifacts / "worker.endpoint.json"
    direct = read_json(endpoint_path)
    if worker_receipt.get("endpoint_sha256") != digest(endpoint_path):
        raise ValueError("endpoint report does not match the worker receipt")
    electron = read_json(artifacts / "electron.receipt.json")
    qualification = qualify({
        "evidence_kind": "real_runtime", "asset_sha256": smoke.MODEL_SHA256,
        "corpus_sha256": digest(CORPUS), "expected_backend": "sherpa",
        "expected_model_sha256": smoke.MODEL_SHA256, "expected_case_rows": corpus["evaluation_cases"],
        "default_config_sha256": corpus["default_config_sha256"],
        "expected_effective_config_sha256": corpus["effective_config_sha256"],
        "worker_reference": {"model_sha256": smoke.MODEL_SHA256, "audio_sha256": smoke.AUDIO_SHA256,
                             "window_texts": smoke.EXPECTED_WINDOW_TEXTS},
        "worker_receipt": worker_receipt, "electron_receipt": electron,
    }, artifact_root=artifacts)
    if not qualification["runtime_qualified"]:
        raise ValueError("paired runtime evidence is incomplete")
    if not direct["run_id"] == electron["run_id"] == worker_receipt["run_id"]:
        raise ValueError("cross-run qualification evidence")
    workers = direct["rows"]
    worker_rows = {row["case_id"]: row for row in worker_receipt["case_rows"]}
    if set(worker_rows) != set(cases) or len(worker_rows) != len(worker_receipt["case_rows"]):
        raise ValueError("worker qualification corpus is incomplete")
    native_rows = {row["case_id"]: row for row in electron["case_rows"]}
    if set(native_rows) != set(cases) or len(native_rows) != len(electron["case_rows"]):
        raise ValueError("native qualify corpus is incomplete")
    observed = {}
    for key, case in cases.items():
        worker = workers[key]["baseline"]
        native = native_rows[key]
        captured = worker_rows[key]
        if any(row["case_sha256"] != case["case_sha256"] for row in (worker, native, captured)):
            raise ValueError(f"qualification case identity mismatch: {key}")
        observed[f"worker/{key}"] = {"case_sha256": case["case_sha256"], "errors": bound_worker_baseline(case, worker, captured)}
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
