"""Qualification for paired worker and Electron closeout captures."""

from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any, Mapping

MODEL_SHA256 = "2c20f03265ee6144c566fd18b0f7bbb4f0d005d11ce9440dd641920210f4c33a"
AUDIO_SHA256 = "f762591b44f3672e4b5b464d89912d43e12510082a8471c5fb85ec03dcb9d794"
EXPECTED_WINDOW_TEXTS = [
    "Exam Type: CT chest PE protocol. Indication: 54-year-old female, shortness of breath, evaluate for PE. Technique: Standard protocol. Findings: Pulmonary vasculature: The main PA is patent. There are filling defects in the segmental",
    "branches of the right lower lobe, compatible with acute PE. No saddle embolus. Lungs: No pneumothorax. Small bilateral effusions, right greater than left.\n\nImpression:",
    ": Acute segmental PE, right lower lobe.",
]
EXPECTED_BACKEND = "sherpa"
MAX_CORPUS_BYTES = 64 * 1024
MAX_CAPTURE_BYTES = 1024 * 1024
MAX_CASES = 128
MAX_TEXT_CHARS = 32 * 1024
SHA256 = re.compile(r"[0-9a-f]{64}\Z")
IDENTIFIER = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\Z")
STATUSES = {"passed", "failed", "unrun"}


def _json_bytes(value: Any) -> bytes:
    try:
        return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")
    except (TypeError, ValueError) as exc:
        raise ValueError("value is not canonical JSON data") from exc


def _hash(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _digest(value: Any, label: str) -> str:
    if not isinstance(value, str) or SHA256.fullmatch(value) is None:
        raise ValueError(f"{label} must be a lowercase SHA-256 digest")
    return value


def _text(value: Any, label: str, empty: bool = False) -> str:
    if not isinstance(value, str) or len(value) > MAX_TEXT_CHARS or (not empty and not value.strip()):
        raise ValueError(f"{label} must be bounded text")
    return value


def _id(value: Any, label: str) -> str:
    if not isinstance(value, str) or IDENTIFIER.fullmatch(value) is None:
        raise ValueError(f"{label} must be a bounded identifier")
    return value


def _map(value: Any, label: str) -> Mapping[str, Any]:
    if not isinstance(value, Mapping):
        raise ValueError(f"{label} must be an object")
    return value


def qualification_config() -> dict[str, Any]:
    """Source-pinned shipped defaults, independent of this host's environment."""
    path = Path(__file__).resolve().parent / "inference_worker.py"
    try:
        data = path.read_bytes()
        if not data or len(data) > 512 * 1024:
            raise ValueError("worker source size is invalid")
        source = data.decode("utf-8").replace("\r\n", "\n")
    except (OSError, UnicodeDecodeError) as exc:
        raise ValueError("cannot read shipped worker source defaults") from exc
    required = (
        '_raw_backend = (os.getenv("INFERENCE_BACKEND") or "sherpa").strip().lower()',
        'INFERENCE_BACKEND = "sherpa" if _raw_backend in ("", "sherpa") else "openvino"',
        'def _env_flag(name: str) -> bool:',
        'return os.environ.get(name, "").strip().lower() in ("1", "true", "yes", "on")',
        'ENABLE_ABBREVIATION_EXPANSION = _env_flag("OMSAT_ABBREVIATIONS")',
        'ENABLE_SPELL_CORRECTION = _env_flag("OMSAT_SPELL_CORRECT")',
        "def derive_thread_count() -> int:",
        'if _raw_threads is None or _raw_threads.strip() == "":\n        num_threads = derive_thread_count()',
        "num_threads=num_threads,",
    )
    if any(fragment not in source for fragment in required):
        raise ValueError("shipped worker source defaults no longer match qualification")
    return {
        "inference_backend": "sherpa",
        "abbreviation_expansion": False,
        "spell_correction": False,
        "omsat_num_threads": "cpu_derived",
        "sherpa_num_threads": "derived",
    }


def effective_qualification_config() -> dict[str, Any]:
    config = qualification_config()
    config["omsat_num_threads"] = 2
    config["sherpa_num_threads"] = 2
    return config


def config_sha256(config: Mapping[str, Any] | None = None) -> str:
    if config is None:
        config = qualification_config()
    if not isinstance(config, Mapping):
        raise ValueError("configuration must be an object")
    return _hash(_json_bytes(dict(config)))


def default_config_sha256() -> str:
    return config_sha256(qualification_config())


def effective_config_sha256() -> str:
    return config_sha256(effective_qualification_config())


def _cases(value: Any, label: str) -> list[dict[str, Any]]:
    if not isinstance(value, list) or not value or len(value) > MAX_CASES:
        raise ValueError(f"{label} must be a bounded nonempty list")
    rows, identities = [], {}
    for index, raw in enumerate(value):
        row = dict(_map(raw, f"{label}[{index}]"))
        case_id = _id(row.get("case_id"), f"{label}[{index}].case_id")
        case_sha = _digest(row.get("case_sha256"), f"{label}[{index}].case_sha256")
        if case_id in identities:
            raise ValueError(f"{label} contains duplicate case IDs")
        identities[case_id] = case_sha
        if "expected_text" in row:
            _text(row["expected_text"], f"{label}[{index}].expected_text", empty=True)
        rows.append(row)
    return rows


def _identity(rows: list[dict[str, Any]], label: str) -> dict[str, str]:
    result = {}
    for index, row in enumerate(rows):
        key = _id(row.get("case_id"), f"{label}[{index}].case_id")
        value = _digest(row.get("case_sha256"), f"{label}[{index}].case_sha256")
        if key in result:
            raise ValueError(f"{label} contains duplicate case IDs")
        result[key] = value
    return result


def _capture_path(root: Any, raw_path: Any, claimed: Any, label: str) -> tuple[Path, bytes, str]:
    if not isinstance(raw_path, str) or not raw_path or len(raw_path) > 512:
        raise ValueError(f"{label}.capture_path must be a bounded relative path")
    if (PurePosixPath(raw_path).is_absolute() or PureWindowsPath(raw_path).is_absolute()
            or PureWindowsPath(raw_path).drive
            or any(part == ".." for part in raw_path.replace(chr(92), "/").split("/"))):
        raise ValueError(f"{label}.capture_path must stay under artifact_root")
    digest = _digest(claimed, f"{label}.capture_sha256")
    try:
        root_path = Path(root).resolve(strict=True)
        path = (root_path / raw_path).resolve(strict=True)
        path.relative_to(root_path)
        if not root_path.is_dir() or not path.is_file():
            raise ValueError(f"{label}.capture_path must name a file under artifact_root")
        size = path.stat().st_size
        if size <= 0 or size > MAX_CAPTURE_BYTES:
            raise ValueError(f"{label}.capture file size is invalid")
        data = path.read_bytes()
    except (OSError, TypeError, ValueError) as exc:
        raise ValueError(f"{label}.capture_path is invalid or outside artifact_root") from exc
    if len(data) != size or _hash(data) != digest:
        raise ValueError(f"{label}.capture_sha256 does not match capture bytes")
    return path, data, digest


def _real_capture(data: bytes, receipt: Mapping[str, Any], route: str) -> None:
    try:
        capture = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ValueError(f"{route} capture must be UTF-8 JSON") from exc
    capture = _map(capture, f"{route} capture")
    if (set(capture) != {"run_id", "path", "case_rows"}
            or capture.get("run_id") != receipt.get("run_id")
            or capture.get("path") != route
            or capture.get("case_rows") != receipt.get("case_rows")):
        raise ValueError(f"{route} receipt rows are not bound to capture bytes")


def _pid(value: Any, label: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        raise ValueError(f"{label} must be a positive observed PID")
    return value


def _process_identity(row: Mapping[str, Any], prefix: str, label: str) -> tuple[int, str]:
    pid = _pid(row.get(prefix + "_pid"), label + " PID")
    ticks = row.get(prefix + "_ticks")
    if (not isinstance(ticks, str) or re.fullmatch(r"[1-9][0-9]{0,19}", ticks) is None
            or int(ticks) > 0xffffffffffffffff):
        raise ValueError(f"{label} creation ticks are invalid")
    return pid, ticks


def _artifact_pairs(manifest: Mapping[str, Any], root: Any, real: bool):
    backend = manifest.get("expected_backend")
    if not isinstance(backend, str) or not backend:
        raise ValueError("expected_backend is required")
    model = _digest(manifest.get("expected_model_sha256"), "expected_model_sha256")
    asset = _digest(manifest.get("asset_sha256"), "asset_sha256")
    corpus = _digest(manifest.get("corpus_sha256"), "corpus_sha256")
    default = _digest(manifest.get("default_config_sha256"), "default_config_sha256")
    effective = _digest(manifest.get("expected_effective_config_sha256"), "expected_effective_config_sha256")
    expected = _cases(manifest.get("expected_case_rows"), "expected_case_rows")
    receipts = {route: _map(manifest.get(f"{route}_receipt"), f"{route}_receipt")
                for route in ("worker", "electron")}
    used_pids, used_identities, files, result_rows, case_files = set(), set(), {}, {}, set()
    run_id = None

    for route, receipt in receipts.items():
        if receipt.get("path") != route:
            raise ValueError(f"{route} receipt path is invalid")
        current_run = _id(receipt.get("run_id"), f"{route} run_id")
        if run_id is None:
            run_id = current_run
        elif run_id != current_run:
            raise ValueError("route receipts must share one run_id")
        if (receipt.get("backend") != backend
                or _digest(receipt.get("model_sha256"), f"{route} model") != model):
            raise ValueError(f"{route} backend or model is unexpected")
        for name, expected_hash in (
            ("asset_sha256_before_spawn", asset), ("asset_sha256_after_exit", asset),
            ("corpus_sha256", corpus), ("default_config_sha256", default),
            ("effective_config_sha256", effective),
        ):
            if _digest(receipt.get(name), f"{route} {name}") != expected_hash:
                raise ValueError(f"{route} {name} differs from expected provenance")
        app_pid = _pid(receipt.get("app_pid"), f"{route} app_pid")
        worker_pid = _pid(receipt.get("worker_pid"), f"{route} worker_pid")
        if app_pid == worker_pid:
            raise ValueError("route app and worker PIDs must be distinct")
        if not real:
            if app_pid in used_pids or worker_pid in used_pids:
                raise ValueError("fixture route PIDs must be distinct")
            used_pids.update((app_pid, worker_pid))
        elif route == "worker":
            if app_pid in used_pids or worker_pid in used_pids:
                raise ValueError("direct worker PIDs must be distinct")
            used_pids.update((app_pid, worker_pid))

        if real:
            app_identity = _process_identity(receipt, "app", f"{route} app")
            worker_identity = _process_identity(receipt, "worker", f"{route} worker")
            if route == "worker":
                used_identities.update((app_identity, worker_identity))

        observed = receipt.get("case_rows")
        if not isinstance(observed, list) or len(observed) != len(expected):
            raise ValueError(f"{route} receipt is missing case rows")
        rows = [dict(_map(row, f"{route} case row")) for row in observed]
        if _identity(rows, f"{route} case rows") != _identity(expected, "expected cases"):
            raise ValueError(f"{route} case identities differ from expected cases")

        for index, row in enumerate(rows):
            if not real and row.get("status") not in STATUSES:
                raise ValueError(f"{route} row {index} status is invalid")
            if not real:
                continue
            if row.get("status") != "passed":
                raise ValueError(f"{route} row {index} has no completed capture")
            row_app = _pid(row.get("app_pid"), f"{route} row app_pid")
            row_worker = _pid(row.get("worker_pid"), f"{route} row worker_pid")
            if row_app == row_worker:
                raise ValueError(f"{route} row app and worker PIDs must be distinct")
            row_app_identity = _process_identity(row, "app", f"{route} row app")
            row_worker_identity = _process_identity(row, "worker", f"{route} row worker")
            if route == "worker":
                if (row_app_identity, row_worker_identity) != (app_identity, worker_identity):
                    raise ValueError("direct worker rows must use the observed route PIDs")
                _text(row.get("raw_text"), f"worker row {index} raw_text", empty=True)
                _text(row.get("processed_text"), f"worker row {index} processed_text", empty=True)
                raw_windows, processed_windows = row.get("raw_window_texts"), row.get("processed_window_texts")
                if (not isinstance(raw_windows, list) or not raw_windows
                        or len(raw_windows) > 64 or not isinstance(processed_windows, list)
                        or len(processed_windows) != len(raw_windows)):
                    raise ValueError("worker window text arrays must have a matching positive count")
                if any(not isinstance(text, str) or len(text) > MAX_TEXT_CHARS
                       for text in raw_windows + processed_windows):
                    raise ValueError("worker window text arrays contain invalid text")
                if (" ".join(raw_windows).strip() != row["raw_text"]
                        or " ".join(processed_windows).strip() != row["processed_text"]):
                    raise ValueError("worker aggregate text differs from captured windows")
            else:
                if index == 0 and (row_app_identity, row_worker_identity) != (app_identity, worker_identity):
                    raise ValueError("electron top-level PIDs must identify the first case")
                if row_app_identity in used_identities or row_worker_identity in used_identities:
                    raise ValueError("electron case identities must be distinct from all prior processes")
                used_identities.update((row_app_identity, row_worker_identity))
                _text(row.get("expected_text"), f"electron row {index} expected_text", empty=True)
                _text(row.get("editor_text"), f"electron row {index} editor_text", empty=True)
                case_path, case_bytes, case_hash = _capture_path(
                    root, row.get("capture_path"), row.get("capture_sha256"),
                    f"electron case row {index}",
                )
                if any(case_path == path or case_hash == digest
                       for path, digest in case_files):
                    raise ValueError("electron case captures must be distinct")
                try:
                    case_payload = _map(json.loads(case_bytes.decode("utf-8")), "electron case capture")
                except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                    raise ValueError("electron case capture must be UTF-8 JSON") from exc
                bound_row = {key: value for key, value in row.items()
                             if key not in {"status", "capture_path", "capture_sha256"}}
                if dict(case_payload) != bound_row:
                    raise ValueError("electron case row is not bound to its capture bytes")
                case_files.add((case_path, case_hash))

        path, data, digest = _capture_path(root, receipt.get("capture_path"),
                                           receipt.get("capture_sha256"), f"{route}_receipt")
        files[route] = (path, data, digest)
        if real:
            _real_capture(data, receipt, route)
        result_rows[route] = rows

    if files["worker"][0] == files["electron"][0] or files["worker"][2] == files["electron"][2]:
        raise ValueError("worker and Electron captures must be distinct files and bytes")
    if any(path in {files["worker"][0], files["electron"][0]}
           or digest in {files["worker"][2], files["electron"][2]}
           for path, digest in case_files):
        raise ValueError("electron case captures must differ from route captures")
    return expected, result_rows

def _counts(rows: list[dict[str, Any]]) -> dict[str, int]:
    return {name: sum(row["status"] == name for row in rows) for name in ("passed", "failed", "unrun")}


def _result(kind: str, rows: list[dict[str, Any]], runtime: bool = False) -> dict[str, Any]:
    counts = _counts(rows)
    total = len(rows)
    passed = total > 0 and counts == {"passed": total, "failed": 0, "unrun": 0}
    return {
        "evidence_kind": kind,
        "passed": passed,
        "runtime_qualified": bool(runtime and passed),
        "counts": counts,
        "denominators": {
            "required_rows": total,
            "completed_rows": counts["passed"] + counts["failed"],
            "unrun_rows": counts["unrun"],
        },
        "rows": rows,
    }


def _synthetic(manifest: Mapping[str, Any]) -> dict[str, Any]:
    if manifest.get("required_paths") != ["worker", "electron"]:
        raise ValueError("synthetic required_paths must include worker and electron")
    if _digest(manifest.get("model_sha256"), "model_sha256") != MODEL_SHA256:
        raise ValueError("synthetic model hash is not pinned")
    pairs = manifest.get("pairs")
    if not isinstance(pairs, list) or not pairs or len(pairs) > MAX_CASES:
        raise ValueError("synthetic pairs must be a bounded nonempty list")
    rows, seen = [], set()
    for index, pair_value in enumerate(pairs):
        pair = _map(pair_value, f"pairs[{index}]")
        pair_id = _id(pair.get("pair_id"), f"pairs[{index}].pair_id")
        if pair_id in seen:
            raise ValueError("synthetic pair IDs must be unique")
        seen.add(pair_id)
        input_hash = _digest(pair.get("input_sha256"), f"pairs[{index}].input_sha256")
        expected_worker = _text(pair.get("worker_expected_text"), "worker_expected_text")
        worker = _map(pair.get("worker"), "worker")
        if worker.get("state") == "unrun":
            status = "unrun"
        elif worker.get("state") != "completed":
            status = "failed"
        else:
            raw = _text(worker.get("raw_text"), "worker.raw_text", empty=True)
            processed = _text(worker.get("processed_text"), "worker.processed_text", empty=True)
            status = "passed" if raw == expected_worker and processed == expected_worker else "failed"
        row = {"pair_id": pair_id, "path": "worker", "input_sha256": input_hash, "status": status}
        for key in ("raw_text", "processed_text"):
            if key in worker:
                row[key] = _text(worker[key], f"worker.{key}", empty=True)
        rows.append(row)

        electron = _map(pair.get("electron_case"), "electron_case")
        case_id = _id(electron.get("case_id"), "electron_case.case_id")
        case_sha = _digest(electron.get("case_sha256"), "electron_case.case_sha256")
        expected = _text(electron.get("expected_text"), "electron_case.expected_text", empty=True)
        if electron.get("state") == "unrun":
            status = "unrun"
        elif electron.get("state") != "completed":
            status = "failed"
        else:
            editor = _text(electron.get("editor_text"), "electron_case.editor_text", empty=True)
            _digest(electron.get("capture_sha256"), "electron_case.capture_sha256")
            events = electron.get("predecessor_events")
            if not isinstance(events, list) or len(events) > 64:
                raise ValueError("predecessor_events must be a bounded list")
            status = "passed" if editor == expected and not events else "failed"
        row = {"pair_id": pair_id, "path": "electron", "case_id": case_id,
               "case_sha256": case_sha, "expected_text": expected, "status": status}
        if "editor_text" in electron:
            row["editor_text"] = _text(electron["editor_text"], "electron_case.editor_text", empty=True)
        rows.append(row)
    return _result("synthetic_fixture", rows)


def _artifact_fixture(manifest: Mapping[str, Any], root: Any) -> dict[str, Any]:
    if root is None:
        raise ValueError("artifact_root is required")
    _, routed = _artifact_pairs(manifest, root, real=False)
    rows = [
        {"pair_id": row["case_id"], "case_id": row["case_id"],
         "case_sha256": row["case_sha256"], "path": route, "status": row["status"]}
        for route in ("worker", "electron") for row in routed[route]
    ]
    return _result("artifact_fixture", rows)


def _pinned_corpus(manifest: Mapping[str, Any]) -> list[dict[str, Any]]:
    path = Path(__file__).resolve().parent / "closeout_fixtures" / "manifest.json"
    try:
        data = path.read_bytes()
        if not data or len(data) > MAX_CORPUS_BYTES:
            raise ValueError("committed corpus manifest size is invalid")
        corpus = _map(json.loads(data.decode("utf-8")), "committed corpus")
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ValueError("committed corpus manifest is missing or invalid") from exc
    committed_hash = _hash(data)
    if _digest(manifest.get("corpus_sha256"), "corpus_sha256") != committed_hash:
        raise ValueError("corpus hash does not match committed manifest bytes")
    if (corpus.get("default_config_sha256") != default_config_sha256()
            or manifest.get("default_config_sha256") != default_config_sha256()):
        raise ValueError("default config hash differs from shipped source defaults")
    if (corpus.get("effective_config_sha256") != effective_config_sha256()
            or manifest.get("expected_effective_config_sha256") != effective_config_sha256()):
        raise ValueError("effective config hash differs from pinned closeout config")
    expected = _cases(corpus.get("evaluation_cases"), "committed evaluation_cases")
    supplied = _cases(manifest.get("expected_case_rows"), "expected_case_rows")
    if _json_bytes(expected) != _json_bytes(supplied):
        raise ValueError("case rows differ from committed corpus")
    return expected


def _real(manifest: Mapping[str, Any], root: Any) -> dict[str, Any]:
    if root is None:
        raise ValueError("artifact_root is required for real runtime evidence")
    if (manifest.get("expected_backend") != EXPECTED_BACKEND
            or _digest(manifest.get("expected_model_sha256"), "expected_model_sha256") != MODEL_SHA256
            or _digest(manifest.get("asset_sha256"), "asset_sha256") != MODEL_SHA256):
        raise ValueError("real backend or model is not pinned")
    cases = _pinned_corpus(manifest)
    reference = _map(manifest.get("worker_reference"), "worker_reference")
    pinned = {"model_sha256": MODEL_SHA256, "audio_sha256": AUDIO_SHA256,
              "window_texts": EXPECTED_WINDOW_TEXTS}
    if dict(reference) != pinned:
        raise ValueError("worker reference differs from pinned real-model reference")
    reference_hash = _hash(_json_bytes({"audio_sha256": AUDIO_SHA256, "window_texts": EXPECTED_WINDOW_TEXTS}))
    worker = _map(manifest.get("worker_receipt"), "worker_receipt")
    electron = _map(manifest.get("electron_receipt"), "electron_receipt")
    if (_digest(worker.get("reference_sha256"), "worker reference_sha256") != reference_hash
            or _digest(worker.get("audio_sha256"), "worker audio_sha256") != AUDIO_SHA256
            or worker.get("window_texts") != EXPECTED_WINDOW_TEXTS):
        raise ValueError("worker receipt differs from pinned reference")
    if (_digest(worker.get("asset_sha256"), "worker asset_sha256") != MODEL_SHA256
            or _digest(electron.get("asset_sha256"), "electron asset_sha256") != MODEL_SHA256):
        raise ValueError("route asset is not the pinned real model")
    _, routed = _artifact_pairs(manifest, root, real=True)
    expected_texts = {row["case_id"]: row.get("expected_text") for row in cases}
    rows = []
    for route in ("worker", "electron"):
        for row in routed[route]:
            if route == "electron" and "expected_text" in row and row["expected_text"] != expected_texts[row["case_id"]]:
                raise ValueError("electron expected_text differs from committed corpus")
            result = {"pair_id": row["case_id"], "case_id": row["case_id"],
                      "case_sha256": row["case_sha256"], "path": route, "status": "passed"}
            for key in ("raw_text", "processed_text", "raw_window_texts", "processed_window_texts", "expected_text", "editor_text"):
                if key in row:
                    result[key] = row[key]
            rows.append(result)
    return _result("real_runtime", rows, runtime=True)


def qualify(manifest: Mapping[str, Any], artifact_root: Any = None) -> dict[str, Any]:
    """Run fixture math or verify artifact-backed and pinned real evidence."""
    manifest = _map(manifest, "manifest")
    kind = manifest.get("evidence_kind")
    if kind == "synthetic_fixture":
        return _synthetic(manifest)
    if kind == "artifact_fixture":
        return _artifact_fixture(manifest, artifact_root)
    if kind == "real_runtime":
        return _real(manifest, artifact_root)
    raise ValueError("evidence_kind is not recognized")
