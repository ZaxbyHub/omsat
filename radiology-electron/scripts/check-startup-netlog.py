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

Not proven by a single run: that Chromium flushed every event before the
forced stop. The same forced stop of a build WITHOUT the switch does leave
its WPAD/DNS/socket events in the log (that is how the defect was measured),
which is the evidence that events reach the file before the stop.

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
from typing import Any

KEEP_MARKER = ".check-startup-netlog"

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
        text = path.read_text(encoding="utf-8", errors="replace").lstrip("\ufeff")
    except OSError as e:
        raise UnusableLog(f"cannot read {path}: {e}")
    try:
        whole = json.loads(text)
    except json.JSONDecodeError:
        whole = None
    if whole is not None:
        # A finalized log: it must have the exact shape, or it proves nothing.
        if not isinstance(whole, dict) or "constants" not in whole or not isinstance(whole.get("events"), list):
            raise UnusableLog(f"{path} is JSON but not a net-log (needs constants and an events list)")
        return whole["constants"], whole["events"], ""
    lines = text.splitlines()
    try:
        start = next(i for i, ln in enumerate(lines) if ln.strip() == '"events": [')
        constants = json.loads("".join(lines[:start]).rstrip().rstrip(",") + "}")["constants"]
    except (StopIteration, json.JSONDecodeError, KeyError, TypeError) as e:
        raise UnusableLog(f"no parsable constants/events header in {path} ({e.__class__.__name__})")
    events, note = [], ""
    body = [ln.strip() for ln in lines[start + 1:]]
    for i, ln in enumerate(body):
        lineno = start + 2 + i
        if not ln:
            continue
        if ln.startswith("]"):
            # The writer only closes the array once; nothing event-like may follow.
            if any('"type"' in rest for rest in body[i + 1:]):
                raise UnusableLog(f"event data after the end of the events array (line {lineno}) in {path}")
            break
        try:
            events.append(json.loads(ln.rstrip(",")))
            continue
        except json.JSONDecodeError:
            pass
        # Only a genuinely cut-short FINAL line (one event, not closed) may be
        # skipped; anything else means the log is damaged.
        last = not any(rest.strip() for rest in body[i + 1:])
        closed = ln.rstrip(",").endswith("}")
        if not last or closed or "},{" in ln.replace(" ", ""):
            raise UnusableLog(f"unparsable event line {lineno} in {path}")
        note = " (last line cut short by the stop, ignored)"
    return constants, events, note


def classify(constants: Any, events: list) -> tuple:
    """(bad proxy configs, activity counter). Raises UnusableLog on any event
    whose shape is not what Chromium writes."""
    if not isinstance(constants, dict) or not isinstance(constants.get("logEventTypes"), dict):
        raise UnusableLog("constants.logEventTypes is missing or not a mapping")
    names = {v: k for k, v in constants["logEventTypes"].items() if isinstance(v, int)}
    activity = collections.Counter()
    bad_configs = []
    for n, ev in enumerate(events):
        if not isinstance(ev, dict) or not isinstance(ev.get("type"), int):
            raise UnusableLog(f"event {n} is not an object with an integer type")
        params = ev.get("params", {})
        if not isinstance(params, dict):
            raise UnusableLog(f"event {n} has non-object params")
        name = names.get(ev["type"], f"UNKNOWN_EVENT_TYPE_{ev['type']}")
        if name == "PROXY_CONFIG_CHANGED":
            cfg = params.get("new_config", {})
            if not isinstance(cfg, dict):
                raise UnusableLog(f"event {n}: PROXY_CONFIG_CHANGED new_config is not an object")
            if any(cfg.get(k) for k in ("auto_detect", "pac_url", "single_proxy", "proxy_per_scheme")):
                bad_configs.append(cfg)
        if not name.startswith(IGNORED) and (name.startswith(ACTIVITY) or name.startswith("UNKNOWN_EVENT_TYPE_")):
            activity[name] += 1
    return bad_configs, activity


def analyse(path: Path) -> int:
    try:
        constants, events, note = load(path)
        bad_configs, activity = classify(constants, events)
    except UnusableLog as e:
        print(f"FAIL unusable net-log: {e}")
        return 2
    except Exception as e:  # never let a malformed log end in a traceback
        print(f"FAIL unusable net-log: {e.__class__.__name__}: {e}")
        return 2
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
    ap.add_argument("--keep-dir", help="keep the net-log, app output and user-data dir here; must be new, empty, or a previous --keep-dir (it is emptied first)")
    ap.add_argument("--analyse", help="only analyse this existing net-log")
    args = ap.parse_args()
    if args.seconds < 5:
        print("FAIL --seconds must be at least 5")
        return 2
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
        work = Path(args.keep_dir).resolve()
        marker = work / KEEP_MARKER
        # Only ever empty a directory this script created: never the app
        # dir, an ancestor of it, or an unrelated non-empty directory.
        if work == app_dir.resolve() or work in app_dir.resolve().parents:
            print(f"FAIL --keep-dir {work} is the app directory or one of its parents")
            return 2
        if work.exists() and any(work.iterdir()) and not marker.is_file():
            print(f"FAIL --keep-dir {work} is not empty and was not made by this script")
            return 2
        shutil.rmtree(work, ignore_errors=True)  # never analyse a previous run's log
        if work.exists() and any(p.name != KEEP_MARKER for p in work.iterdir()):
            print(f"FAIL could not empty --keep-dir {work} (files in use?)")
            return 2
        work.mkdir(parents=True, exist_ok=True)
        marker.write_text("check-startup-netlog.py keep dir\n", encoding="utf-8")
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
            stopped = stop_tree(proc)
            # The app must have been alive right up to our own stop: an exit
            # code other than taskkill's/SIGKILL's means it died by itself.
            if not exited and proc.returncode not in (1, -9):
                exited, code = True, proc.returncode
        if not stopped:
            print("FAIL the app could not be stopped; its net-log may still be changing")
            return 2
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
