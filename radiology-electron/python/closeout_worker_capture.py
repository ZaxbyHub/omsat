"""Run the pinned worker on the committed synthetic audio in an owned directory."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import tempfile
import time


import test_real_model_smoke as smoke
from closeout_model_cleanup import observe
from closeout_capture_evidence import config_sha256, effective_qualification_config, qualification_config
from closeout_model_gate import captured_promotion_rows, endpoint_rows, promotion_decision, score_text, validate_split

HERE = Path(__file__).resolve().parent
FIXTURES = HERE / "closeout_fixtures"
CORPUS = FIXTURES / "manifest.json"
ARMS = {"baseline": (0, 0), "leading": (3200, 0), "trailing": (0, 4800)}
HEADER = re.compile(r"(?:^|[\n.]\s*)([a-z][a-z ]{1,30}):", re.I)
WORD = re.compile(r"[a-z0-9]+(?:\.[0-9]+)?")
ALIASES = {"three": "3", "six": "6", "seventh": "7", "eleventh": "11",
           "7th": "7", "11th": "11", "millimeters": "mm", "centimeters": "cm"}


def digest(path):
    with path.open("rb") as data:
        return hashlib.file_digest(data, "sha256").hexdigest()


def write_json(root, name, obj, max_bytes=512 * 1024):
    data = (json.dumps(obj, ensure_ascii=True, separators=(",", ":"), sort_keys=True) + "\n").encode()
    if len(data) > max_bytes:
        raise ValueError(f"capture exceeded byte cap: {name}")
    with (root / name).open("xb") as file:
        file.write(data)
    return hashlib.sha256(data).hexdigest()


class QualificationWorker(smoke._Worker):
    """Use the existing protocol client with finite pipe record and total limits."""

    @staticmethod
    def _pump(stream, sink):
        total = 0
        while line := stream.readline(65_537):
            total += len(line)
            if len(line) > 65_536 or total > 2 * 1024**2:
                return  # The client deadline then aborts the owned worker.
            sink(line)


def normalized(text):
    text = text.lower().replace("twenty twenty four", "2024").replace("twenty twenty-four", "2024")
    return " ".join(ALIASES.get(token, token) for token in WORD.findall(text))


def meaning_rows(case, text):
    if "target" not in case:
        return []
    name = case["family"].lower()
    target, other = normalized(case["target"]), normalized(case["other"])
    if case["family"] == "T-MEASURE":
        expected = {"measurements": {name: {"value": 3, "unit": target.split()[-1],
                    "witnesses": {"exact": [target], "wrong_unit": [other]}}}}
    elif case["family"] == "E-DATE":
        expected = {"dates": {name: {"value": target, "witnesses": {"exact": [target], "wrong": [other]}}}}
    else:
        expected = {"labels": {name: {"expected": "present",
                    "witnesses": {"present": [target], "absent": [other]}}}}
    return score_text([{"case_id": case["case_id"], "expected": expected, "text": normalized(text)}])["rows"]


def text_errors(case, text):
    labels = {value.lower().strip() for value in HEADER.findall(text)}
    allowed = {value.lower().strip() for value in HEADER.findall(case["expected_text"])}
    errors = {"unsupported_label_added"} if labels - allowed else set()
    if allowed - labels:
        errors.add("heading_missing")
    observed = normalized(text).split()
    expected = normalized(case["expected_text"]).split()
    if not observed or observed[0] != expected[0]:
        errors.add("leading_word_changed")
    if not observed or observed[-1] != expected[-1]:
        errors.add("final_word_dropped")
    for row in meaning_rows(case, text):
        if row["outcome"] != "exact":
            errors.add(row["category"] + "_" + row["outcome"])
    return sorted(errors)


def capture_windows(worker, pcm, request_prefix):
    tail = None
    windows = []
    for index, (first, end, low, high) in enumerate(smoke.schedule_windows(len(pcm) // 2)):
        options = {"keep_from_s": low, "keep_to_s": high}
        if tail is not None:
            options.update(prev_tail_text=tail["text"], prev_tail_start_s=tail["start_s"] - smoke.STRIDE_SECONDS)
        started = time.monotonic_ns()
        result = worker.transcribe(request_prefix + str(index), smoke._wav_bytes(pcm[first * 2:end * 2]), options)
        elapsed_ms = (time.monotonic_ns() - started) / 1_000_000
        if "error" in result or result.get("backend") != "sherpa":
            raise RuntimeError(f"worker did not transcribe {request_prefix}")
        if not isinstance(result.get("raw_text"), str) or not isinstance(result.get("text"), str):
            raise RuntimeError("observer did not return both stages")
        unit_tokens = normalized(result["text"]).split()
        windows.append({"first_token": unit_tokens[0] if unit_tokens else None,
                        "last_token": unit_tokens[-1] if unit_tokens else None, "first": first, "end": end, "keep_from_s": low, "keep_to_s": high,
                        "raw_text": result["raw_text"], "text": result["text"], "finalize_ms": elapsed_ms})
        tail = result.get("tail")
    if not windows:
        raise ValueError("no scheduled samples")
    return windows

def seam_status(case, windows, shift):
    """Score fixture onset against the window output after keep-range selection."""
    rows = []
    for marker in case.get("seam", ()):
        sample = marker["sample"] + shift
        owned = []
        for index, window in enumerate(windows):
            low = window["first"] + int(window["keep_from_s"] * smoke.SAMPLE_RATE)
            high = window["end"] if window["keep_to_s"] is None else window["first"] + int(window["keep_to_s"] * smoke.SAMPLE_RATE)
            if low <= sample < high:
                owned.append(index)
        if len(owned) != 1:
            raise ValueError("boundary anchor does not have exactly one kept window")
        counts = [normalized(w["text"]).split().count(marker["word"]) for w in windows]
        status = "missing" if counts[owned[0]] == 0 else "duplicate" if sum(counts) > 1 else "retained"
        rows.append({
            **marker, "source_sample": marker["sample"], "sample": sample,
            "window": owned[0], "counts": counts, "status": status,
        })
    return rows


def report_case(case, windows, shift, arm):
    text = " ".join(window["text"] for window in windows).strip()
    markers = seam_status(case, windows, shift)
    errors = text_errors(case, text)
    errors.extend("seam_marker_" + marker["status"] for marker in markers if marker["status"] != "retained")
    expected_words = normalized(case["expected_text"]).split()
    observed_words = normalized(text).split()
    return {
        "case_id": case["case_id"], "case_sha256": case["case_sha256"],
        "voice": case["voice"], "rate": case["rate"], "variant": case["variant"],
        "preceding_silence_ms": case["preceding_silence_ms"], "audio_context": ARMS[arm],
        "config_sha256": config_sha256({**effective_qualification_config(), "audio_context": ARMS[arm]}),
        "actual_text": text, "exact": observed_words == expected_words, "errors": sorted(set(errors)),
        "first_token": observed_words[0] if observed_words else None,
        "last_token": observed_words[-1] if observed_words else None,
        "expected_first_token": expected_words[0], "expected_last_token": expected_words[-1],
        "seam_markers": markers, "windows": windows,
        "meaning": {"raw": meaning_rows(case, " ".join(w["raw_text"] for w in windows)),
                    "processed": meaning_rows(case, text)},
        "finalize_ms": sum(w["finalize_ms"] for w in windows),
    }


def compare_endpoints(case, baseline, candidate):
    expected = case["expected_text"].split()
    return endpoint_rows([{
        "case_id": case["case_id"], "split_id": case["split"], "voice": case["voice"],
        "rate_wpm": len(expected) * 60 * smoke.SAMPLE_RATE / case["samples"],
        "preceding_silence_ms": case["preceding_silence_ms"], "window_start_s": 0.0,
        "window_end_s": candidate["windows"][-1]["end"] / smoke.SAMPLE_RATE,
        "expected_first_token": expected[0], "expected_last_token": expected[-1],
        "supported_labels": HEADER.findall(case["expected_text"]),
        "baseline_text": baseline["actual_text"], "candidate_text": candidate["actual_text"],
        "baseline_finalize_ms": baseline["finalize_ms"], "candidate_finalize_ms": candidate["finalize_ms"],
        "baseline_config_sha256": baseline["config_sha256"], "candidate_config_sha256": candidate["config_sha256"],
    }])[0]


def load_corpus():
    if not 0 < CORPUS.stat().st_size <= 65_536:
        raise ValueError("invalid committed manifest size")
    corpus = json.loads(CORPUS.read_bytes())
    if (corpus["effective_config_sha256"] != config_sha256(effective_qualification_config())
        or corpus["default_config_sha256"] != config_sha256(qualification_config())):
        raise ValueError("corpus configuration did not match the verifier")
    split = {}
    for label, cap in (("evaluation", 16), ("tuning", 8)):
        cases = corpus[label + "_cases"]
        if not 1 <= len(cases) <= cap:
            raise ValueError("invalid case count")
        split[label] = [{**case, "content": case["expected_text"]} for case in cases]
    if not validate_split(split)["valid"]:
        raise ValueError("fixture split overlaps")
    return corpus


def read_fixture(case):
    path = FIXTURES / case["audio"]
    if path.resolve(strict=True).parent != FIXTURES or not 0 < path.stat().st_size < 1_000_000:
        raise ValueError("fixture path or size invalid")
    if digest(path) != case["case_sha256"]:
        raise ValueError(f"fixture hash mismatch: {case['case_id']}")
    pcm = smoke._read_pcm16(path)
    if len(pcm) != 2 * case["samples"]:
        raise ValueError(f"fixture sample mismatch: {case['case_id']}")
    return pcm


def require_worker_defaults(worker, ready):
    import psutil

    env = {key.upper(): value for key, value in psutil.Process(worker.proc.pid).environ().items()}
    required = {"INFERENCE_BACKEND": "sherpa", "OMSAT_NUM_THREADS": "2", "SHERPA_NUM_THREADS": "2"}
    if (ready.get("backend") != "sherpa" or any(env.get(k) != v for k, v in required.items())
        or any(k in env for k in ("OMSAT_ABBREVIATIONS", "OMSAT_SPELL_CORRECT"))):
        raise ValueError("worker startup does not match fixed qualification settings")

def run(args):
    if not re.fullmatch(r"[a-zA-Z0-9-]{16,64}", args.run_id):
        raise ValueError("invalid run identity")
    if not args.artifact_root.is_dir() or args.artifact_root.is_symlink():
        raise ValueError("artifact root must be an owned existing directory")
    root = args.artifact_root.resolve()
    corpus = load_corpus()
    before = digest(smoke.MODEL)
    if before != smoke.MODEL_SHA256 or digest(args.reference) != smoke.AUDIO_SHA256:
        raise ValueError("pinned model or reference recording mismatch")
    if digest(smoke.MODEL.with_name("tokens.txt")) != "b43987c0f8f660068a166d155f02b1e439d1f03dda36d50759b4e282e98814f2":
        raise ValueError("tokenizer table differs from pinned release asset")
    os.environ.update(OMSAT_NUM_THREADS="2", SHERPA_NUM_THREADS="2")
    smoke.STARTUP_TIMEOUT_S = 45
    smoke.REQUEST_TIMEOUT_S = 30
    evidence_rows = []
    grid = {}
    with tempfile.TemporaryDirectory(prefix="direct-worker-", dir=root) as owned:
        worker = QualificationWorker(Path(owned), HERE / "closeout_worker_observer.py")
        try:
            pid = worker.proc.pid
            app_ticks, worker_ticks = str(observe(os.getpid())), str(observe(pid))
            require_worker_defaults(worker, worker.wait_ready())
            reference = [w["text"] for w in capture_windows(worker, smoke._read_pcm16(args.reference), "reference-")]
            if reference != smoke.EXPECTED_WINDOW_TEXTS:
                raise ValueError("unchanged exact public reference did not match")
            for case in corpus["tuning_cases"] + corpus["evaluation_cases"]:
                pcm = read_fixture(case)
                reports = {}
                for arm, (lead, end) in ARMS.items():
                    if arm != "baseline" and (args.reference_only or case["split"] != "evaluation"):
                        continue
                    windows = capture_windows(worker, bytes(lead * 2) + pcm + bytes(end * 2), case["case_id"] + "-" + arm + "-")
                    reports[arm] = report_case(case, windows, lead, arm)
                    if arm != "baseline":
                        reports[arm]["endpoint_comparison"] = compare_endpoints(case, reports["baseline"], reports[arm])
                grid[case["case_id"]] = reports
                baseline = reports["baseline"]
                if case["split"] == "evaluation":
                    evidence_rows.append({"case_id": case["case_id"], "case_sha256": case["case_sha256"],
                        "status": "passed", "raw_text": " ".join(w["raw_text"] for w in baseline["windows"]).strip(),
                        "processed_text": baseline["actual_text"], "app_pid": os.getpid(), "app_ticks": app_ticks, "worker_pid": pid, "worker_ticks": worker_ticks,
                        "raw_window_texts": [w["raw_text"] for w in baseline["windows"]],
                        "processed_window_texts": [w["text"] for w in baseline["windows"]]})
                print("WORKER_CASE", case["case_id"], flush=True)
            if str(observe(os.getpid())) != app_ticks or str(observe(pid)) != worker_ticks:
                raise ValueError("direct worker identity changed during capture")
        finally:
            worker.close()
        if worker.proc.returncode != 0:
            raise ValueError("real worker did not exit cleanly")
    after = digest(smoke.MODEL)
    if after != before:
        raise ValueError("model bytes changed during capture")
    capture_hash = write_json(root, "worker.capture.json", {"run_id": args.run_id, "path": "worker", "case_rows": evidence_rows})
    receipt = {"run_id": args.run_id, "path": "worker", "backend": "sherpa", "app_pid": os.getpid(), "app_ticks": app_ticks, "worker_pid": pid, "worker_ticks": worker_ticks,
        "model_sha256": before, "asset_sha256": before,
        "asset_sha256_before_spawn": before, "asset_sha256_after_exit": after,
        "effective_config_sha256": corpus["effective_config_sha256"], "default_config_sha256": corpus["default_config_sha256"],
        "corpus_sha256": digest(CORPUS), "capture_path": "worker.capture.json", "capture_sha256": capture_hash,
        "reference_sha256": config_sha256({"audio_sha256": smoke.AUDIO_SHA256, "window_texts": reference}),
        "audio_sha256": smoke.AUDIO_SHA256, "window_texts": reference, "case_rows": evidence_rows}
    baseline = {key: value["baseline"] for key, value in grid.items()}
    baseline_identity = config_sha256(baseline)
    comparisons = {}
    for arm in ("leading", "trailing") if not args.reference_only else ():
        ids = [case["case_id"] for case in corpus["evaluation_cases"]]
        rows = captured_promotion_rows(grid, ids, arm)
        comparisons[arm] = promotion_decision({"rows": rows, "evaluation_case_ids": ids,
            "candidate_evaluation_case_ids": ids, "tuning_case_ids": [c["case_id"] for c in corpus["tuning_cases"]],
            "baseline_artifact_sha256": baseline_identity})
    endpoint_digest = write_json(root, "worker.endpoint.json", {"run_id": args.run_id, "baseline_sha256": baseline_identity,
        "default_arm": "baseline", "rows": grid, "comparisons": comparisons})
    receipt["endpoint_sha256"] = endpoint_digest
    write_json(root, "worker.receipt.json", receipt, 65_536)
    print(f"Verified exact reference and {len(evidence_rows)} scoped cases on the worker path.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--artifact-root", required=True, type=Path)
    parser.add_argument("--reference", required=True, type=Path)
    parser.add_argument("--run-id", required=True)
    parser.add_argument("--reference-only", action="store_true")
    run(parser.parse_args())
