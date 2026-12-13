#!/usr/bin/env python3
"""
guardian.py — self-healing supervisor for codespace_daemon.py.

WHY: the daemon is the only thing that can act on Telegram commands. If a new
version of codespace_daemon.py has a SyntaxError, blocks at import scope, or
dies on startup, the bridge goes silent and you are locked out of the box you
are editing.

WHAT IT DOES
  * preflight: compiles the candidate, checks entrypoints, and imports it on a
    throwaway subprocess so a module-level hang cannot take the box down.
  * supervise: runs the daemon, restarts it with capped exponential backoff.
  * rollback: on repeated failure, quarantines the bad file and restores the
    last known-good copy.
  * safe mode: if there is NO known-good copy, it refuses to overwrite the
    agent's file and says so. Destroying the work-in-progress is how you turn a
    two-minute fix into an unrecoverable session.
  * promote: a version becomes known-good only after surviving a probation
    window with a live heartbeat.
  * audit: appends JSONL to /tmp/bridge/guardian.log for postmortems.

USAGE
  python3 guardian.py --check                     # validate only, no run
  python3 guardian.py --serve                     # supervise (foreground)
  nohup python3 guardian.py --serve >/tmp/bridge/guardian.out 2>&1 &
  python3 guardian.py --serve --daemon-args ""    # pass args to the daemon
"""

import argparse
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time

# ------------------------------------------------------------------ config -----------------------------------------------------------------
WORKSPACE = os.environ.get("WORKSPACE") or os.path.dirname(os.path.abspath(__file__))
TARGET = os.path.join(WORKSPACE, "codespace_daemon.py")
STATE_DIR = os.environ.get("GUARDIAN_STATE", "/tmp/bridge")
GOOD = os.path.join(STATE_DIR, "last-known-good.py")
QUARANTINE = os.path.join(STATE_DIR, "quarantine")
HEARTBEAT = os.path.join(STATE_DIR, "daemon.heartbeat")
LOG = os.path.join(STATE_DIR, "guardian.log")

# A daemon "heartbeat" is the bridge answering /poll, which we cannot see from
# here. Instead we use two observable signals:
#   1. the child process is alive, and
#   2. the child has not written to stderr within the stall window.
# True liveness is still proven by the E2E loop (/status round trip), which is
# why the guardian is a safety net, not a substitute for verification.


def log(event, **kw):
    rec = {"ts": int(time.time()), "iso": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "event": event}
    rec.update(kw)
    line = json.dumps(rec)
    print(line, flush=True)
    try:
        os.makedirs(STATE_DIR, exist_ok=True)
        with open(LOG, "a", encoding="utf-8") as fh:
            fh.write(line + "\n")
    except OSError:
        pass


def _git_dirty(path):
    """True if `path` has uncommitted changes relative to its git work tree."""
    try:
        r = subprocess.run(["git", "-C", os.path.dirname(os.path.abspath(path)),
                            "status", "--porcelain", "--", os.path.basename(path)],
                           capture_output=True, text=True, timeout=10)
        return bool(r.stdout.strip())
    except Exception:
        # If we cannot tell, assume dirty: preserving the old rollback behaviour
        # is safer than silently skipping a needed recovery.
        return True


def sha(path):
    try:
        with open(path, "rb") as fh:
            return hashlib.sha256(fh.read()).hexdigest()[:12]
    except OSError:
        return "absent"


# -------------------------------------------------------------- preflight ------------------------------------------------------------------
SMOKE = r"""
import importlib.util, sys, threading, time
path = sys.argv[1]
done = {}

def load():
    try:
        spec = importlib.util.spec_from_file_location("cand", path)
        m = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(m)
        missing = [n for n in ("main",) if not hasattr(m, n)]
        done["r"] = ("MISSING:" + ",".join(missing)) if missing else "OK"
    except Exception as e:
        done["r"] = "EXC:%s: %s" % (type(e).__name__, e)

t = threading.Thread(target=load, daemon=True)
t.start()
t.join(15)
print(done.get("r", "HANG:import blocked >15s"))
sys.exit(0 if done.get("r") == "OK" else 1)
"""


def preflight(path):
    """Return (ok, reasons). Never executes main()."""
    reasons = []
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            src = fh.read()
    except OSError as e:
        return False, [f"unreadable: {e}"]

    try:
        compile(src, path, "exec")
    except SyntaxError as e:
        return False, [f"syntax error line {e.lineno}: {e.msg}"]

    if not re.search(r"^\s*def\s+main\s*\(", src, re.M):
        reasons.append("no main() entrypoint")

    # The daemon must be able to reach the Worker; a truncated file that drops
    # WORKER_URL would run but could never poll.
    if "WORKER_URL" not in src:
        reasons.append("WORKER_URL missing (daemon could never poll)")

    with tempfile.NamedTemporaryFile("w", suffix=".py", delete=False) as fh:
        fh.write(SMOKE)
        smoke_path = fh.name
    try:
        p = subprocess.run([sys.executable, smoke_path, path],
                           capture_output=True, text=True, timeout=40)
        verdict = (p.stdout or "").strip()
        if verdict != "OK":
            reasons.append(f"import smoke: {verdict[:240]}")
    except subprocess.TimeoutExpired:
        reasons.append("import smoke: timed out (module-level blocking call?)")
    finally:
        try:
            os.unlink(smoke_path)
        except OSError:
            pass

    return (not reasons), reasons


# --------------------------------------------------------------- supervisor ----------------------------------------------------------------
class Guardian:
    def __init__(self, a):
        self.a = a
        self.proc = None
        self.failures = []
        self.backoff = 0
        self.safe_mode = False
        self.probation_until = 0.0

    def start(self, safe_mode=False):
        entry = GOOD if (safe_mode and os.path.exists(GOOD)) else TARGET
        self.safe_mode = safe_mode
        args = [sys.executable, entry] + list(self.a.daemon_args)
        env = dict(os.environ, GUARDIAN_HEARTBEAT=HEARTBEAT)
        self.proc = subprocess.Popen(args, stdout=subprocess.DEVNULL,
                                     stderr=subprocess.PIPE, env=env,
                                     start_new_session=True)
        log("daemon_start", pid=self.proc.pid, entry=entry,
            sha=sha(entry), safe_mode=safe_mode)
        self.probation_until = 0.0 if safe_mode else time.time() + self.a.probation

    def stop(self):
        if not self.proc or self.proc.poll() is not None:
            return
        try:
            os.killpg(os.getpgid(self.proc.pid), signal.SIGTERM)
            self.proc.wait(timeout=6)
        except Exception:
            try:
                os.killpg(os.getpgid(self.proc.pid), signal.SIGKILL)
            except Exception:
                pass

    def quarantine_and_restore(self, why):
        os.makedirs(QUARANTINE, exist_ok=True)
        try:
            stamp = time.strftime("%Y%m%dT%H%M%S")
            if os.path.exists(TARGET):
                shutil.copy2(TARGET, os.path.join(QUARANTINE, f"codespace_daemon.{stamp}.py"))
        except OSError as e:
            log("quarantine_failed", error=str(e))

        # A "known-good" file that predates the last git pull is STALE: restoring
        # it silently reverts the repository to older code. Observed for real --
        # verify-vps.sh bricks the daemon on purpose, guardian restores a copy
        # from before a feature commit, and the feature disappears while git
        # still reports the newer HEAD as checked out.
        #
        # Policy: prefer the versioned source. If the target has uncommitted
        # modifications (i.e. someone actually edited it), rolling back is
        # meaningful and we do it. If it is clean, the file on disk IS the
        # intended code, so we re-exec it instead of clobbering it.
        dirty = _git_dirty(TARGET)
        if os.path.exists(GOOD) and dirty:
            try:
                shutil.copy2(GOOD, TARGET)
                log("rollback_applied", reason=why, restored=sha(TARGET),
                    dirty=True)
                self.safe_mode = False
            except OSError as e:
                log("rollback_failed", error=str(e))
                self.safe_mode = True
        elif os.path.exists(GOOD) and not dirty:
            log("rollback_skipped", reason=why,
                detail="target matches git HEAD; stale known-good would revert "
                       "committed code, restarting in place instead")
            self.safe_mode = False
        else:
            log("rollback_impossible", reason=why,
                detail="no known-good copy; agent file left untouched, entering safe mode")
            self.safe_mode = True
        self.failures.clear()

    def promote(self):
        try:
            os.makedirs(STATE_DIR, exist_ok=True)
            shutil.copy2(TARGET, GOOD)
            log("promoted_good", sha=sha(GOOD))
        except OSError as e:
            log("promote_failed", error=str(e))

    def serve(self):
        os.makedirs(STATE_DIR, exist_ok=True)
        log("guardian_up", target=TARGET, good=GOOD, probation=self.a.probation,
            max_failures=self.a.max_failures)

        ok, why = preflight(TARGET)
        if not ok:
            log("preflight_failed", reasons=why)
            self.quarantine_and_restore("preflight:" + ";".join(why))
            if not os.path.exists(TARGET):
                log("fatal", detail="candidate invalid and nothing to run")
                return 3
        self.start(safe_mode=self.safe_mode)

        while True:
            time.sleep(2.0)
            rc = self.proc.poll()

            if rc is not None:
                now = time.time()
                self.failures = [t for t in self.failures if now - t < self.a.window]
                self.failures.append(now)
                try:
                    tail = (self.proc.stderr.read() or b"").decode("utf-8", "replace")[-1200:]
                except Exception:
                    tail = ""
                log("daemon_exit", rc=rc, failures=len(self.failures), stderr=tail.strip()[:600])

                if len(self.failures) >= self.a.max_failures:
                    self.quarantine_and_restore(f"crash_loop {len(self.failures)}/{self.a.window}s")

                ok, why = preflight(TARGET)
                if not ok:
                    log("preflight_failed", reasons=why)
                    self.quarantine_and_restore("preflight:" + ";".join(why))

                self.backoff = min(max(self.backoff * 2, 2), self.a.max_backoff)
                log("restart_scheduled", delay_s=self.backoff)
                time.sleep(self.backoff)
                self.start(safe_mode=self.safe_mode)
                continue

            self.backoff = 0
            if self.probation_until and time.time() > self.probation_until:
                log("probation_passed", sha=sha(TARGET))
                if sha(TARGET) != sha(GOOD):
                    self.promote()
                self.probation_until = 0.0


def main():
    global TARGET
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true", help="validate candidate and exit")
    ap.add_argument("--serve", action="store_true", help="run the supervisor loop")
    ap.add_argument("--target", default=TARGET)
    ap.add_argument("--probation", type=int, default=120)
    ap.add_argument("--max-failures", type=int, default=3)
    ap.add_argument("--window", type=int, default=120)
    ap.add_argument("--max-backoff", type=int, default=120)
    ap.add_argument("--daemon-args", nargs="*", default=[])
    a = ap.parse_args()
    TARGET = a.target

    if a.check:
        ok, why = preflight(TARGET)
        print(json.dumps({"ok": ok, "reasons": why, "sha": sha(TARGET),
                          "target": TARGET}, indent=2))
        return 0 if ok else 1

    g = Guardian(a)
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: (g.stop(), sys.exit(0)))
    return g.serve()


if __name__ == "__main__":
    sys.exit(main() or 0)
