"""Offline invariant at the network layer: the built app must make no network
activity at startup.

Launches the built app (out/) with a Chromium net-log, waits, stops the whole
process tree, then fails on any proxy auto-detection (WPAD/PAC), DNS, socket,
TLS, HTTP or URL activity in the log. Run from radiology-electron/ after
`npm run build`:

    python scripts/check-startup-netlog.py [--seconds 30] [--keep-dir DIR]
    python scripts/check-startup-netlog.py --analyse PATH   # an existing log

Background (audit D-01): without app.commandLine.appendSwitch("no-proxy-server")
Chromium follows the Windows "automatically detect settings" proxy mode and
runs WPAD discovery at startup (DHCP queries, DNS lookups for "wpad").

What a pass proves: the app's main process ran (it wrote logs/main.log in the
throwaway user-data dir), stayed up for the whole window, and Chromium logged
no network activity. With the switch in place Chromium may log no events at
all, so the liveness check, not the event count, is what makes a pass mean
something. Whether WPAD would have run without the switch depends on the
host's proxy settings; src/main/__tests__/offline-network.test.ts pins the
switch itself on every OS.

The net-log covers Chromium (main and renderer) only; the Python worker is a
separate process this check cannot see.

Exit codes: 0 pass, 1 network activity or non-direct proxy, 2 the check could
not run or its evidence is unusable (no log, unreadable log, app died, app
never reached its main-process code).
"""
import argparse
import collections
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

# Event-name prefixes that mean the network stack did something.
ACTIVITY = (
    "PAC_FILE_", "WPAD_", "PROXY_RESOLUTION", "HOST_RESOLVER_", "DNS_", "SOCKET_", "TCP_",
    "UDP_", "SSL_", "TLS_", "HTTP_", "HTTP2_", "QUIC_", "URL_REQUEST", "WEB_SOCKET",
)
# Bookkeeping that sends nothing, seen on a clean shutdown with the switch:
# closing an empty QUIC pool and writing the HTTP server-properties prefs.
IGNORED = ("QUIC_SESSION_POOL_CLOSE_ALL_SESSIONS", "HTTP_SERVER_PROPERTIES_")


class UnusableLog(Exception):
    pass


def load(path: Path) -> tuple:
    """Return (constants, events, note). The file writer puts the constants on
    the first line, then '"events": [', then one event per line; a process
    stopped by force leaves the array open and may cut the last line short."""
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError as e:
        raise UnusableLog(f"cannot read {path}: {e}")
    try:
        whole = json.loads(text)
        return whole["constants"], whole.get("events", []), ""
    except (json.JSONDecodeError, KeyError, TypeError):
        pass
    lines = text.splitlines()
    try:
        start = next(i for i, ln in enumerate(lines) if ln.strip() == '"events": [')
        constants = json.loads("".join(lines[:start]).rstrip().rstrip(",") + "}")["constants"]
    except (StopIteration, json.JSONDecodeError, KeyError, TypeError) as e:
        raise UnusableLog(f"no parsable constants/events header in {path} ({e.__class__.__name__})")
    events, note = [], ""
    body = [ln.strip() for ln in lines[start + 1:]]
    for i, ln in enumerate(body):
        if not ln:
            continue
        if ln.startswith("]"):
            break
        try:
            events.append(json.loads(ln.rstrip(",")))
        except json.JSONDecodeError:
            if any(rest.strip() for rest in body[i + 1:]):
                raise UnusableLog(f"unparsable event line {start + 2 + i} in {path}")
            note = " (last line cut short by the stop, ignored)"
    return constants, events, note


def analyse(path: Path) -> int:
    try:
        constants, events, note = load(path)
        names = {v: k for k, v in constants["logEventTypes"].items()}
    except (UnusableLog, KeyError, TypeError, AttributeError) as e:
        print(f"FAIL unusable net-log: {e}")
        return 2
    activity = collections.Counter()
    bad_configs = []
    for ev in events:
        if not isinstance(ev, dict):
            continue
        name = names.get(ev.get("type"), f"UNKNOWN_EVENT_TYPE_{ev.get('type')}")
        if name == "PROXY_CONFIG_CHANGED":
            cfg = (ev.get("params") or {}).get("new_config") or {}
            if any(cfg.get(k) for k in ("auto_detect", "pac_url", "single_proxy", "proxy_per_scheme")):
                bad_configs.append(cfg)
        if not name.startswith(IGNORED) and (name.startswith(ACTIVITY) or name.startswith("UNKNOWN_EVENT_TYPE_")):
            activity[name] += 1
    for cfg in bad_configs:
        print(f"FAIL proxy config is not direct: {json.dumps(cfg)}")
    for name, n in sorted(activity.items()):
        print(f"FAIL network activity: {name} x{n}")
    if bad_configs or activity:
        return 1
    print(f"OK no proxy detection and no network activity ({len(events)} events{note})")
    return 0


def electron_binary(app_dir: Path) -> Path:
    pkg = app_dir / "node_modules" / "electron"
    rel = (pkg / "path.txt").read_text(encoding="utf-8").strip() if (pkg / "path.txt").exists() else (
        "electron.exe" if os.name == "nt" else "electron"
    )
    return pkg / "dist" / rel


def stop_tree(proc: subprocess.Popen) -> bool:
    """Stop the app and every child; True when the main process is gone."""
    if os.name == "nt":
        r = subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True, text=True)
        if r.returncode != 0 and proc.poll() is None:
            print(f"warning: taskkill exited {r.returncode}: {r.stderr.strip()[:200]}")
    else:
        proc.kill()
    try:
        proc.wait(timeout=15)
    except subprocess.TimeoutExpired:
        print("warning: the app was still running 15 s after the stop")
        return False
    time.sleep(1)  # let child processes release the log and user-data files
    return True


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--seconds", type=int, default=30)
    ap.add_argument("--keep-dir", help="keep the net-log, app output and user-data dir here (emptied first)")
    ap.add_argument("--analyse", help="only analyse this existing net-log")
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
    if args.keep_dir:
        work = Path(args.keep_dir)
        shutil.rmtree(work, ignore_errors=True)  # never analyse a previous run's log
        work.mkdir(parents=True)
        tmp = None
    else:
        tmp = tempfile.TemporaryDirectory(prefix="omsat-netlog-", ignore_cleanup_errors=True)
        work = Path(tmp.name)
    try:
        log_path, user_data = work / "netlog.json", work / "userdata"
        with open(work / "app-output.txt", "wb") as out:
            proc = subprocess.Popen(
                [str(exe), ".", f"--log-net-log={log_path}", "--net-log-capture-mode=Everything",
                 f"--user-data-dir={user_data}"],
                cwd=app_dir, stdout=out, stderr=subprocess.STDOUT,
            )
            time.sleep(args.seconds)
            exited = proc.poll() is not None
            code = proc.returncode
            stop_tree(proc)
        if exited:
            # An app that died during startup never reached the code under
            # test, so a quiet log proves nothing.
            print(f"FAIL the app exited during the {args.seconds} s window (code {code})")
            return 2
        main_log = user_data / "logs" / "main.log"
        if not main_log.is_file() or main_log.stat().st_size == 0:
            print(f"FAIL the app's main process never wrote {main_log.relative_to(work)}: it did not reach index.ts")
            return 2
        if not log_path.is_file() or log_path.stat().st_size == 0:
            print("FAIL no net-log was written")
            return 2
        return analyse(log_path)
    finally:
        if tmp is not None:
            tmp.cleanup()


if __name__ == "__main__":
    sys.exit(main())
