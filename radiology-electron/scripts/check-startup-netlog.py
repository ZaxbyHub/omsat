"""Offline invariant at the network layer: the built app must make no network
activity at startup.

Launches the built app (out/) with a Chromium net-log, waits, stops the whole
process tree, then fails on any proxy auto-detection (WPAD/PAC), DNS, socket
or URL activity in the log. Run from radiology-electron/ after `npm run build`:

    python scripts/check-startup-netlog.py [--seconds 30] [--keep-log PATH]
    python scripts/check-startup-netlog.py --analyse PATH   # an existing log

Background (audit D-01): without app.commandLine.appendSwitch("no-proxy-server")
Chromium follows the Windows "automatically detect settings" proxy mode and
runs WPAD discovery at startup (DHCP queries, DNS lookups for "wpad").

The net-log covers Chromium (main and renderer) only; the Python worker is a
separate process this check cannot see.
"""
import argparse
import collections
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

# Event names that mean the network stack did something. Matched by prefix.
ACTIVITY = (
    "PAC_FILE_DECIDER", "WPAD_", "HOST_RESOLVER_", "SOCKET_OPEN", "SOCKET_CONNECT",
    "TCP_CONNECT", "UDP_CONNECT", "URL_REQUEST_START_JOB", "HTTP_STREAM_", "QUIC_SESSION",
    "DNS_TRANSACTION",
)
# Shutdown bookkeeping that sends nothing.
IGNORED = {"QUIC_SESSION_POOL_CLOSE_ALL_SESSIONS"}


def load(path: Path) -> dict:
    text = path.read_text(encoding="utf-8", errors="replace")
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        # A stopped process leaves the events array open: close it after the
        # last complete event (or at once when none was written).
        body = text.rstrip()
        if body.endswith("["):
            return json.loads(body + "]}")
        return json.loads(body[: body.rfind("},") + 1] + "]}")


def analyse(path: Path) -> int:
    log = load(path)
    names = {v: k for k, v in log["constants"]["logEventTypes"].items()}
    activity = collections.Counter()
    bad_configs = []
    for ev in log.get("events", []):
        name = names.get(ev.get("type"), str(ev.get("type")))
        if name == "PROXY_CONFIG_CHANGED":
            cfg = (ev.get("params") or {}).get("new_config") or {}
            if any(cfg.get(k) for k in ("auto_detect", "pac_url", "single_proxy", "proxy_per_scheme")):
                bad_configs.append(cfg)
        if name not in IGNORED and name.startswith(ACTIVITY):
            activity[name] += 1
    for cfg in bad_configs:
        print(f"FAIL proxy config is not direct: {json.dumps(cfg)}")
    for name, n in sorted(activity.items()):
        print(f"FAIL network activity: {name} x{n}")
    if bad_configs or activity:
        return 1
    print(f"OK no proxy detection and no network activity ({len(log.get('events', []))} events)")
    return 0


def electron_binary(app_dir: Path) -> Path:
    pkg = app_dir / "node_modules" / "electron"
    rel = (pkg / "path.txt").read_text(encoding="utf-8").strip() if (pkg / "path.txt").exists() else (
        "electron.exe" if os.name == "nt" else "electron"
    )
    return pkg / "dist" / rel


def stop_tree(proc: subprocess.Popen) -> None:
    if os.name == "nt":
        subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True)
    else:
        proc.kill()
    try:
        proc.wait(timeout=15)
    except subprocess.TimeoutExpired:
        pass
    time.sleep(1)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--seconds", type=int, default=30)
    ap.add_argument("--keep-log")
    ap.add_argument("--analyse")
    args = ap.parse_args()
    if args.analyse:
        return analyse(Path(args.analyse))
    app_dir = Path.cwd()
    if not (app_dir / "out" / "main").is_dir():
        print("FAIL out/main is missing: run `npm run build` first")
        return 2
    exe = electron_binary(app_dir)
    if not exe.exists():
        print(f"FAIL electron binary not found at {exe} (run: node node_modules/electron/install.js)")
        return 2
    with tempfile.TemporaryDirectory(prefix="omsat-netlog-") as tmp:
        log_path = Path(args.keep_log) if args.keep_log else Path(tmp) / "netlog.json"
        user_data = Path(tmp) / "userdata"
        proc = subprocess.Popen(
            [str(exe), ".", f"--log-net-log={log_path}", "--net-log-capture-mode=Everything",
             f"--user-data-dir={user_data}"],
            cwd=app_dir, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        time.sleep(args.seconds)
        if proc.poll() is not None:
            # An app that died during startup never reached the code under
            # test, so a quiet log proves nothing.
            print(f"FAIL the app exited during the {args.seconds} s window (code {proc.returncode})")
            stop_tree(proc)
            return 2
        stop_tree(proc)
        if not log_path.exists() or log_path.stat().st_size == 0:
            print("FAIL no net-log was written")
            return 2
        return analyse(log_path)


if __name__ == "__main__":
    sys.exit(main())
