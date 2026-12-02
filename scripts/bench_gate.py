#!/usr/bin/env python3
"""OMSAT benchmark gate (issue #25 / F-118) — the profiler that actually runs.

Supersedes the dead profile_inference.py copies (both exited 1 at import
because their PYTHON_DIR was computed from the wrong base directory). Path
authority here derives from THIS file's real location, so the script works
from any checkout layout:

    repo/
      scripts/bench_gate.py        <- this file
      radiology-electron/python/   <- the inference worker

Modes
-----
--selftest   Deterministic, never writes (stdlib + optional psutil): derivation-formula
             cases, zero-result honesty, tolerance math, path locator.
             Prints "BENCH_GATE SELFTEST PASS" and exits 0 on success.
--run        Measure what this host supports (markdown table on stdout;
             write a JSON artifact wherever --output points).
             Stages that need unprovisioned assets (the MedASR ONNX model is
             a fetched-at-build binary, golden-hash via fetch-assets) are
             recorded as disclosed "not provisioned" rows — those are honest
             holes, not failures. A measurement ERROR exits nonzero.
--gate       Compare a fresh --run against the committed baseline
             (scripts/bench-baseline.json) at ±10% tolerance on measured
             stages. Baseline mismatches on host fingerprint disclose and
             skip (never auto-rewrite a tracked file); pass --rebaseline to
             write a new baseline explicitly.

Offline invariant: this is dev-time tooling; it performs no network I/O and
never ships in the app.
"""

from __future__ import annotations

import argparse
import atexit
import json
import os
import platform
import shutil
import statistics
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_DIR = SCRIPT_DIR.parent
APP_DIR = REPO_DIR / "radiology-electron"
PYTHON_DIR = APP_DIR / "python"
BASELINE_PATH = SCRIPT_DIR / "bench-baseline.json"

TOLERANCE = 0.10  # gate tolerance (±10%) per issue #25


class BenchmarkError(RuntimeError):
    """A measurement produced no usable results (issue #25: never report
    success on zero results — the F-118 swallow class)."""


# ── derivation (mirrors inference_worker.derive_thread_count) ─────────────────


def _knob_thread_count(raw: str | None) -> int | None:
    if raw is None or raw.strip() == "":
        return None
    try:
        value = int(raw)
    except ValueError:
        return None
    return value if value >= 1 else None


def derive_thread_count() -> int:
    """max(2, min(cores, 8)); OMSAT_NUM_THREADS (positive int) overrides."""
    override = _knob_thread_count(os.getenv("OMSAT_NUM_THREADS"))
    if override is not None:
        return override
    physical = None
    try:
        import psutil

        physical = psutil.cpu_count(logical=False)
    except Exception:
        physical = None
    cores = physical or os.cpu_count() or 2
    return max(2, min(cores, 8))


# ── measurement helpers ───────────────────────────────────────────────────────


def _result_is_usable(result: Any) -> bool:
    """False for None / empty containers / empty arrays (bool() raises on
    multi-element numpy arrays, so size is checked explicitly)."""
    if result is None:
        return False
    size = getattr(result, "size", None)
    if size is not None:
        return size > 0
    try:
        return bool(result)
    except Exception:
        return True  # a non-empty object we cannot bool() counts as output


def measure_warm_inference(
    infer_fn: Callable[[], Any],
    iterations: int = 10,
    warmup: int = 2,
) -> dict[str, Any]:
    """Time infer_fn over `iterations` calls after `warmup` calls.

    Raises BenchmarkError when zero iterations succeed — a benchmark that
    measures nothing must fail, not print an empty table (F-118).
    """
    if iterations < 1:
        raise BenchmarkError("iterations must be >= 1")
    for _ in range(warmup):
        infer_fn()
    latencies_ms: list[float] = []
    errors: list[str] = []
    for i in range(iterations):
        start = time.perf_counter()
        try:
            result = infer_fn()
        except Exception as exc:  # noqa: BLE001 - benchmark records, not raises
            errors.append(f"iteration {i}: {type(exc).__name__}: {exc}")
            continue
        elapsed_ms = (time.perf_counter() - start) * 1000.0
        if not _result_is_usable(result):
            # Falsy output (None, empty transcript/container/array) is NOT a
            # usable measurement: successful-but-empty inferences are the
            # exact F-118 swallow class this gate exists to reject.
            errors.append(f"iteration {i}: inference returned no usable result")
            continue
        latencies_ms.append(elapsed_ms)
    if not latencies_ms:
        raise BenchmarkError(
            "warm inference produced 0 usable results in "
            f"{iterations} iterations; errors: {errors[:3] or ['none recorded']}"
        )
    return {
        "iterations": iterations,
        "successful": len(latencies_ms),
        "failed": len(errors),
        "errors": errors[:5],
        "min_ms": min(latencies_ms),
        "median_ms": statistics.median(latencies_ms),
        "max_ms": max(latencies_ms),
    }


def within_tolerance(measured: float, baseline: float, tolerance: float = TOLERANCE) -> bool:
    """±tolerance (fraction) around baseline; zero baseline only gates on zero."""
    if baseline == 0:
        return measured == 0
    return abs(measured - baseline) <= baseline * tolerance


def host_metadata() -> dict[str, Any]:
    entry = {
        "timestamp_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "platform": platform.platform(),
        "machine": platform.machine(),
        "python": sys.version.split()[0],
        "processor": platform.processor(),
        "logical_cores": os.cpu_count(),
    }
    try:
        import psutil

        entry["physical_cores"] = psutil.cpu_count(logical=False)
        entry["ram_gb"] = round(psutil.virtual_memory().total / (1024**3), 1)
    except Exception:
        entry["physical_cores"] = None
        entry["ram_gb"] = None
    entry["derived_threads"] = derive_thread_count()
    entry["host_fingerprint"] = "|".join(
        str(entry.get(k)) for k in ("platform", "processor", "logical_cores", "ram_gb")
    )
    return entry


_BENCH_USER_DATA: str | None = None


def _cleanup_bench_user_data() -> None:
    """Remove the throwaway app-data directory this run created, if any."""
    if _BENCH_USER_DATA and os.path.isdir(_BENCH_USER_DATA):
        shutil.rmtree(_BENCH_USER_DATA, ignore_errors=True)


def _import_worker():
    """Lazy-import the inference worker with a throwaway app-data directory so
    a benchmark never writes into the operator's real application data. The
    override is UNCONDITIONAL: an inherited ELECTRON_USER_DATA_PATH (CI image,
    prior test session) must not redirect benchmark writes into real userData."""
    global _BENCH_USER_DATA
    _BENCH_USER_DATA = tempfile.mkdtemp(prefix="omsat-bench-")
    os.environ["ELECTRON_USER_DATA_PATH"] = _BENCH_USER_DATA
    atexit.register(_cleanup_bench_user_data)
    if str(PYTHON_DIR) not in sys.path:
        sys.path.insert(0, str(PYTHON_DIR))
    import inference_worker

    return inference_worker


def measure_feature_extraction(iterations: int = 20) -> dict[str, Any]:
    """Real measurement: the worker's mel-extraction path over 30 s of audio."""
    worker = _import_worker()
    import numpy as np

    sr = 16000
    audio = np.zeros(sr * 30, dtype=np.float32)
    worker.extract_mel_features(audio)  # warmup (filter-bank build)
    return measure_warm_inference(lambda: worker.extract_mel_features(audio), iterations=iterations)


def model_stage_status() -> dict[str, Any]:
    """Model-dependent stages, disclosed honestly.

    This tool never fabricates a model measurement: without the model the
    stage is not-provisioned; with the model present it is disclosed as
    provisioned-unmeasured (automatic sherpa warm-inference timing is a
    future stage) rather than reported as measured-with-no-numbers."""
    model_path = APP_DIR / "data" / "models" / "medasr-onnx" / "model.int8.onnx"
    if model_path.exists():
        return {
            "status": "provisioned-unmeasured",
            "model": str(model_path),
            "reason": (
                "model provisioned; automatic warm-inference measurement is "
                "not implemented in this tool yet, so the stage is disclosed "
                "rather than fabricated."
            ),
        }
    return {
        "status": "not-provisioned",
        "model": str(model_path),
        "reason": (
            "model.int8.onnx is absent on this host; provision it with "
            "fetch-assets (its golden hash is recorded in "
            "models/MODEL_MANIFEST.md). These rows are disclosed, not "
            "fabricated."
        ),
    }


# ── run / gate ────────────────────────────────────────────────────────────────


def run_bench(iterations: int) -> dict[str, Any]:
    """Measure every stage this host supports; disclose the rest."""
    report: dict[str, Any] = {"host": host_metadata(), "stages": {}}
    try:
        report["stages"]["feature_extraction_30s"] = measure_feature_extraction(iterations=iterations)
    except Exception as exc:  # noqa: BLE001 - recorded as a stage failure
        report["stages"]["feature_extraction_30s"] = {
            "status": "error", "error": f"{type(exc).__name__}: {exc}",
        }
    model = model_stage_status()
    report["stages"]["model_load_and_warm_inference"] = {
        "status": model["status"],
        **({"reason": model["reason"]} if "reason" in model else {"model": model["model"]}),
    }
    report["summary"] = {
        "measured": sorted(
            k for k, v in report["stages"].items() if isinstance(v, dict) and "median_ms" in v
        ),
        "disclosed_unmeasured": sorted(
            k
            for k, v in report["stages"].items()
            if isinstance(v, dict) and v.get("status") in ("not-provisioned", "provisioned-unmeasured")
        ),
        "errored": sorted(
            k for k, v in report["stages"].items() if isinstance(v, dict) and v.get("status") == "error"
        ),
    }
    return report


def markdown_table(report: dict[str, Any]) -> str:
    host = report["host"]
    lines = [
        f"- Host OS: {host['platform']}",
        f"- Host CPU: {host['processor'] or 'unknown'} ({host['physical_cores'] or '?'}p/"
        f"{host['logical_cores'] or '?'}l cores, {host['ram_gb'] or '?'} GB RAM)",
        f"- Derived threads: {host['derived_threads']} | Python {host['python']}",
        "",
        "| Stage | Result |",
        "|---|---|",
    ]
    for name, stage in report["stages"].items():
        if stage.get("status") == "not-provisioned":
            lines.append(f"| {name} | not provisioned (asset absent; provision via fetch-assets) |")
        elif stage.get("status") == "provisioned-unmeasured":
            lines.append(f"| {name} | provisioned but unmeasured (disclosed) |")
        elif stage.get("status") == "error":
            lines.append(f"| {name} | ERROR: {stage.get('error', 'unknown')} |")
        elif "median_ms" not in stage:
            lines.append(f"| {name} | unmeasured (disclosed) |")
        else:
            lines.append(
                f"| {name} | median {stage['median_ms']:.1f} ms "
                f"(min {stage['min_ms']:.1f} / max {stage['max_ms']:.1f} over "
                f"{stage['successful']} runs)"
                + (f", {stage['failed']} FAILED" if stage.get("failed") else "")
                + " |"
            )
    return "\n".join(lines)


def do_run(args: argparse.Namespace) -> int:
    report = run_bench(args.iterations)
    if args.output:
        Path(args.output).write_text(json.dumps(report, indent=2), encoding="utf-8")
        print(f"[bench-gate] artifact written: {args.output}")
    if args.markdown:
        print(markdown_table(report))
    errored = report["summary"]["errored"]
    if errored:
        print(f"[bench-gate] FAIL: errored stages: {', '.join(errored)}", file=sys.stderr)
        return 1
    print(
        "[bench-gate] run complete: "
        f"measured={', '.join(report['summary']['measured']) or 'none'}; "
        f"disclosed={', '.join(report['summary']['disclosed_unmeasured']) or 'none'}"
    )
    return 0


def do_gate(args: argparse.Namespace) -> int:
    report = run_bench(args.iterations)
    if args.rebaseline:
        errored = report["summary"]["errored"]
        if errored:
            print(
                f"[bench-gate] FAIL: refusing to rebaseline over errored stages: "
                f"{', '.join(errored)}",
                file=sys.stderr,
            )
            return 1
        BASELINE_PATH.write_text(json.dumps(report, indent=2), encoding="utf-8")
        print(f"[bench-gate] rebaselined: {BASELINE_PATH}")
        return 0
    if not BASELINE_PATH.exists():
        print(f"[bench-gate] FAIL: baseline missing at {BASELINE_PATH}", file=sys.stderr)
        return 1
    baseline = json.loads(BASELINE_PATH.read_text(encoding="utf-8"))
    if baseline.get("host", {}).get("host_fingerprint") != report["host"]["host_fingerprint"]:
        print(
            "[bench-gate] SKIP (exit 2): baseline was recorded on a different host "
            f"({baseline.get('host', {}).get('host_fingerprint')!r}); "
            "not comparing, not rewriting. Use --rebaseline explicitly to adopt this host."
        )
        return 2
    failures: list[str] = []
    baseline_stages = baseline.get("stages", {})
    stage_names = sorted(set(baseline_stages) | set(report["stages"]))
    for stage in stage_names:
        stats = report["stages"].get(stage, {})
        base = baseline_stages.get(stage, {})
        if not stats:
            failures.append(f"{stage}: present in baseline but absent from this run (dropped stage?)")
            continue
        if stats.get("status") == "not-provisioned" or base.get("status") == "not-provisioned":
            continue
        if stats.get("status") == "error" or "median_ms" not in stats:
            failures.append(f"{stage}: measurement error")
            continue
        if "median_ms" not in base:
            failures.append(f"{stage}: no baseline median")
            continue
        if stats.get("failed"):
            failures.append(
                f"{stage}: {stats['failed']} of {stats['iterations']} iterations failed — "
                "median over survivors is not a trustworthy comparison"
            )
            continue
        if not within_tolerance(stats["median_ms"], base["median_ms"]):
            drift = (stats["median_ms"] - base["median_ms"]) / base["median_ms"] * 100.0
            failures.append(
                f"{stage}: median {stats['median_ms']:.1f} ms vs baseline "
                f"{base['median_ms']:.1f} ms ({drift:+.1f}%, tolerance ±{TOLERANCE:.0%})"
            )
    if failures:
        print("[bench-gate] FAIL: tolerance gate tripped:", file=sys.stderr)
        for line in failures:
            print(f"  - {line}", file=sys.stderr)
        return 1
    print("[bench-gate] PASS: all measured stages within ±10% of baseline")
    return 0


def do_selftest() -> int:
    import unittest.mock as mock

    failures: list[str] = []

    def check(name: str, ok: bool) -> None:
        if not ok:
            failures.append(name)

    # derivation formula (knob + clamp + fallbacks) — mirrors the frozen spec.
    # psutil is optional here (the derive falls back to os.cpu_count without
    # it); the physical-shape cases that need it are skipped when absent.
    try:
        import psutil  # noqa: F401 - mock target
        psutil_available = True
    except ImportError:
        psutil_available = False

    def derived_under(raw: str | None, physical: int | None, logical: int | None) -> int:
        # psutil is genuinely optional: without it, derive_thread_count's own
        # import fails (caught) and the derivation falls back to os.cpu_count.
        # The selftest mirrors that: inject None into sys.modules so the import
        # inside derive_thread_count takes the same ImportError path it would
        # take on a psutil-less host (M4, PR #60 review round 2).
        try:
            import psutil  # noqa: F401 - mock target when present
        except ImportError:
            psutil = None

        # Alias the outer counts: the psutil-mock kwarg is named `logical`
        # (matching psutil's signature) and would shadow the outer logical
        # count inside the closures below.
        logical_count = logical

        saved = os.environ.get("OMSAT_NUM_THREADS")
        if raw is None:
            os.environ.pop("OMSAT_NUM_THREADS", None)
        else:
            os.environ["OMSAT_NUM_THREADS"] = raw

        def fake_logical():
            return logical_count

        def fake_physical(logical: bool = True):
            return physical if not logical else logical_count

        if psutil is not None:
            psutil_ctx = mock.patch.object(psutil, "cpu_count", side_effect=fake_physical)
        else:
            # Hide any real psutil so the derive exercises its no-psutil path.
            psutil_ctx = mock.patch.dict(sys.modules, {"psutil": None})

        try:
            with psutil_ctx, mock.patch("os.cpu_count", side_effect=fake_logical):
                return derive_thread_count()
        finally:
            if saved is None:
                os.environ.pop("OMSAT_NUM_THREADS", None)
            else:
                os.environ["OMSAT_NUM_THREADS"] = saved

    cases: list[tuple[str | None, int | None, int | None, int]] = [
        (None, 10, 16, 8),   # 16 logical / 10 physical -> clamp 8
        (None, 4, 4, 4),     # small host stays at physical
        (None, 2, 4, 2),     # floor respected
        (None, 2, 16, 2),    # physical-first discriminator: logical-first would give 8
        (None, 1, 2, 2),     # floor lifts a 1-core host
        (None, None, None, 2),  # nothing measurable -> floor
        ("3", 10, 16, 3),    # explicit knob wins
        ("16", 10, 16, 16),  # user-explicit honored, no upper clamp
        ("", 10, 16, 8),     # blank knob falls through
        ("abc", 10, 16, 8),  # invalid knob falls through
        ("0", 10, 16, 8),    # non-positive knob falls through
        ("-1", 10, 16, 8),   # negative knob falls through
    ]
    for raw, physical, logical, expected in cases:
        if not psutil_available and physical is not None:
            # physical-shape cases need psutil to mock; the derive falls back
            # to the logical count without it, so skip rather than mis-assert.
            continue
        got = derived_under(raw, physical, logical)
        check(f"derivation({raw!r}, {physical}p/{logical}l) = {got} != {expected}", got == expected)

    # zero-result honesty (F-118 class)
    try:
        measure_warm_inference(lambda: None, iterations=3, warmup=0)
        check("warm inference accepted zero results", False)
    except BenchmarkError:
        pass
    stats = measure_warm_inference(lambda: object(), iterations=3, warmup=0)
    check("warm inference rejected valid results", stats["successful"] == 3)

    # tolerance math
    check("tolerance +9% passes", within_tolerance(1.09, 1.0))
    check("tolerance -9% passes", within_tolerance(0.91, 1.0))
    check("tolerance +11% fails", not within_tolerance(1.11, 1.0))
    check("tolerance zero baseline", not within_tolerance(1.0, 0.0))

    # path locator derives from this file's real location
    check("app dir not found from script location", (APP_DIR / "package.json").exists())
    check("worker dir not found from script location", (PYTHON_DIR / "inference_worker.py").exists())

    if failures:
        print("BENCH_GATE SELFTEST FAIL: " + "; ".join(failures))
        return 1
    print("BENCH_GATE SELFTEST PASS")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="OMSAT benchmark gate (issue #25)")
    parser.add_argument("--selftest", action="store_true", help="deterministic selftest, writes nothing (stdlib + optional psutil)")
    parser.add_argument("--run", action="store_true", help="measure what this host supports")
    parser.add_argument("--gate", action="store_true", help="compare against scripts/bench-baseline.json at ±10%%")
    parser.add_argument("--rebaseline", action="store_true", help="with --gate: write a new baseline explicitly")
    parser.add_argument("--iterations", type=int, default=30, help="iterations per timed stage (baseline recorded at 30)")
    parser.add_argument("--output", help="write the run report JSON here")
    parser.add_argument("--markdown", action="store_true", help="print the markdown table")
    args = parser.parse_args(argv)
    if args.selftest:
        return do_selftest()
    if args.gate:
        return do_gate(args)
    if args.run:
        return do_run(args)
    parser.print_help()
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
