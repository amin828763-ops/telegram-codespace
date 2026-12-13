import os
import re
import pty
import time
import json
import fcntl
import select
import struct
import signal
import termios
import subprocess
import threading
import resource
import sys
import re as _re
import urllib.request
import urllib.error
import urllib.parse
import base64
import hashlib
import sqlite3
import queue
import tarfile
import tempfile
import datetime

# The daemon lives next to this file. C2_WORKSPACE overrides it for unusual
# layouts; GitHub Codespaces mounts a repository at /workspaces/<repo-name>.
WORKSPACE = (os.environ.get("C2_WORKSPACE", "").strip()
             or os.path.dirname(os.path.abspath(__file__)))


def _load_worker_url():
    """Return the Worker base URL: env override, then .worker_url.

    There is deliberately no baked-in default. scripts/install.sh writes
    .worker_url after the Worker is deployed.
    """
    val = os.environ.get("WORKER_URL", "").strip()
    if val:
        return val.rstrip("/")
    try:
        with open(os.path.join(WORKSPACE, ".worker_url"), "r", encoding="utf-8") as f:
            return f.read().strip().rstrip("/")
    except OSError:
        return ""


WORKER_URL = _load_worker_url()
# Phase 10 Clause 2. Projects live HERE, as siblings of the repo -- not inside it.
# A project inside the repo would be committed, pushed and then cloned into every
# other node, which is not what "switch workspace" means.
WORKSPACES_ROOT = "/workspaces"
# A project name is a slug. Validated on the Worker AND here: the Worker's check
# stops a bad name being queued at all, this one stops a bad name that arrived by
# any other route (an old queue row, a hand-written inject) from becoming a path.
PROJECT_SLUG_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
CMD_SCRIPT = "/tmp/c2_cmd.sh"
RUNNER_SCRIPT = "/tmp/c2_runner.sh"
CWD_FILE = "/tmp/c2_cwd.txt"
SECRET_FILE = os.path.join(WORKSPACE, ".bridge_secret")

# ---- Adaptive polling (task 2.2) -------------------------------------------
FAST_POLL = 0.4          # active / recently-active
IDLE_POLL = 2.5          # after the hot window, protect free-tier quota
HOT_WINDOW = 90.0        # seconds after the last command we stay on FAST_POLL
FASTPATH_STEP = 0.05     # in-command tight loop resolution
FASTPATH_BUDGET = 1.2    # how long we try to finish inline before deferring
PROMPT_IDLE = 1.0        # idle-output seconds before we call it "waiting for input"
PREVIEW_GAP = 4.0        # long-running preview cadence
# A job that accepts stdin (cat/read/python REPL) never exits on its own. If it
# also stops producing output, it silently swallows every subsequent command as
# stdin and the bridge *looks* alive while executing nothing. Auto-cancel it.
STALL_TIMEOUT = float(os.environ.get("C2_STALL_TIMEOUT", "180"))


def load_bridge_secret():
    """Read the bridge secret from an untracked local file (never from git).

    Precedence: env override -> ${WORKSPACE}/.bridge_secret
    """
    env_val = os.environ.get("BRIDGE_SECRET", "").strip()
    if env_val:
        return env_val
    try:
        with open(SECRET_FILE, "r", encoding="utf-8") as f:
            val = f.read().strip()
        if val:
            return val
    except OSError:
        pass
    return ""


BRIDGE_SECRET = load_bridge_secret()

REDACT_PATTERNS = [
    r"ghp_[A-Za-z0-9]{20,}",
    r"github_pat_[A-Za-z0-9_]{20,}",
    r"cfut_[A-Za-z0-9]{20,}",
    r"\b\d{8,12}:[A-Za-z0-9_-]{30,}\b",
]
if BRIDGE_SECRET:
    REDACT_PATTERNS.append(re.escape(BRIDGE_SECRET))

ANSI_CSI_RE = re.compile(r"\x1B\[[0-?]*[ -/]*[@-~]")
ANSI_OSC_RE = re.compile(r"\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)")

# Markers use only characters that are inert in both HTML and Markdown so a
# leaked fragment can never corrupt a message. (@ is not special in either.)
MARK_START = "@@C2S:{cid}@@"
MARK_END = "@@C2E:{cid}:{ec}@@"
ANY_MARK_RE = re.compile(r"@@C2[SE]:[^@]*@@")


def start_re(cid):
    # Tolerate PTY \r\n translation and stray blank lines around the marker.
    return re.compile(r"@@" + re.escape(f"C2S:{cid}") + r"@@[ \t]*\r?\n?")


def end_re(cid):
    return re.compile(r"\r?\n?@@" + re.escape(f"C2E:{cid}") + r":(-?\d+)@@[ \t]*\r?\n?")


def strip_markers(text):
    return ANY_MARK_RE.sub("", text)


def redact_and_clean(text):
    """Strip terminal escape sequences, CR artifacts, and sensitive tokens."""
    if not text:
        return ""
    text = ANSI_OSC_RE.sub("", text)
    text = ANSI_CSI_RE.sub("", text)
    # Terminals emit sequence forms the two regexes above miss (e.g. "\x1b>"),
    # and other C0 controls leak in from PTY echo. Strip any residual ESC as a
    # lone byte -- never as a wildcard -- so real characters are not swallowed.
    text = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", text)
    text = re.sub(r"\x1b[@-Z\\-_]", "", text)
    text = text.replace("\x1b", "")
    text = re.sub(r"[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f]", "", text)
    text = text.replace("\r\n", "\n")
    lines = []
    for line in text.split("\n"):
        if "\r" in line:
            line = line.split("\r")[-1]
        lines.append(line)
    cleaned = strip_markers("\n".join(lines))
    for pat in REDACT_PATTERNS:
        if pat:
            cleaned = re.sub(pat, "[REDACTED]", cleaned)
    return cleaned


def _html_escape(text):
    """Escape text that is going into a Telegram HTML message.

    ack_notice bodies are rendered as HTML by the Worker, so a filename with an
    & or < in it would either break the message or be silently mangled.
    """
    return (str(text if text is not None else "")
            .replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;"))


def _in_workspace(path):
    """True if `path` is the workspace or below it."""
    try:
        ws = os.path.realpath(WORKSPACE)
        rp = os.path.realpath(path)
    except Exception:
        return False
    return rp == ws or rp.startswith(ws + os.sep)


def _under_workspaces(path):
    """True if `path` is a project directory under /workspaces.

    Deliberately wider than _in_workspace() and deliberately not unrestricted.
    Phase 10 projects are SIBLINGS of the repo, so the old guard rejected every
    one of them; but "anywhere on disk" is worse, because a command that `cd /tmp`s
    and is then cancelled would respawn the shell in /tmp and every later relative
    path (`.devcontainer/start-services.sh`) would fail with RC=127 -- a failure
    that looks exactly like a broken boot script.
    """
    try:
        root = os.path.realpath(WORKSPACES_ROOT)
        rp = os.path.realpath(path)
    except Exception:
        return False
    if rp == root:
        return False          # the root itself is not a project
    return rp.startswith(root + os.sep)


def _active_workdir():
    """The directory the operator selected, validated against THIS filesystem.

    Read from the Worker (briefly cached) because D1 is the only store that
    survives a node restart: a node-local file alone would silently drop the
    operator back into the repo after every cold boot, and the switch they made
    from their phone would appear to have been ignored.

    Falls back to the repo when the selected directory is gone -- a project the
    operator deleted from a shell must not make every later turn fail.
    """
    want = ""
    try:
        cs = _client_state()
        want = str((cs or {}).get("active_workdir") or "").strip()
    except Exception:
        want = ""
    if want and ".." not in want and _under_workspaces(want) and os.path.isdir(want):
        return want
    if WORKSPACE and os.path.isdir(WORKSPACE):
        return WORKSPACE
    return WORKSPACES_ROOT if os.path.isdir(WORKSPACES_ROOT) else "/"


def get_cwd():
    """The directory the PTY should be sitting in.

    Deliberately restricted to the workspace. A command that `cd /tmp`s and then
    gets cancelled would otherwise respawn the shell in /tmp, and every later
    relative path (`.devcontainer/start-services.sh`) silently becomes
    "command not found" (RC=127). That failure looked like a broken boot script
    but was really the shell's directory drifting out of the repo.
    """
    try:
        if os.path.exists(CWD_FILE):
            with open(CWD_FILE, "r") as f:
                d = f.read().strip()
                # _under_workspaces, not _in_workspace: the operator may now be
                # sitting in a sibling project, and rejecting that would report the
                # repo as the cwd of a command that ran somewhere else.
                if d and os.path.isdir(d) and _under_workspaces(d):
                    return d
    except Exception:
        pass
    # No live PTY position: the operator's selection is the best answer, and it is
    # already filesystem-validated.
    try:
        return _active_workdir()
    except Exception:
        return WORKSPACE if os.path.exists(WORKSPACE) else "/"


def api_request(path, method="GET", data=None, timeout=20):
    url = f"{WORKER_URL}{path}"
    headers = {
        "Authorization": f"Bearer {BRIDGE_SECRET}",
        "Content-Type": "application/json",
        "User-Agent": "Codespace-C2-Daemon/3.0",
    }
    body = json.dumps(data).encode("utf-8") if data else None
    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        if resp.status == 204:
            return None
        raw = resp.read().decode("utf-8")
        return json.loads(raw) if raw else None


def post_ack(payload):
    """Send a structured ack. The Worker renders the Telegram formatting."""
    try:
        payload.setdefault("chat_id", None)
        api_request("/ack", method="POST", data=payload)
    except Exception as e:
        print(f"Ack error: {e}", flush=True)


def ack_result(cmd_id, exit_code, cwd, command, body, duration_ms, status="completed", halt=False):
    post_ack({
        "id": cmd_id,
        "kind": "result",
        "status": status,
        "halt": halt,
        "exit_code": exit_code,
        "cwd": cwd,
        "command": command,
        "body": redact_and_clean(body),
        "duration_ms": int(duration_ms),
    })


def ack_notice(cmd_id, text, status="completed", kind="notice", halt=False):
    post_ack({
        "id": cmd_id,
        "kind": kind,
        "status": status,
        "halt": halt,
        "body": text,
    })


def ack_preview(cmd_id, cwd, command, body):
    post_ack({
        "id": cmd_id,
        "kind": "preview",
        "status": "running",
        "cwd": cwd,
        "command": command,
        "body": redact_and_clean(body),
    })


LEASE_RENEW_SECS = float(os.environ.get("C2_LEASE_RENEW_SECS", "120"))


def renew_lease(cmd_id, timeout=10):
    """One claim-lease renewal. True = renewed, False = the row is no longer ours,
    None = could not tell (the Worker was unreachable).

    False and None MUST stay different. False means the server has already decided
    this command is over — reaped as stale, or acked — and working on it further
    produces results nobody will be told about. None means a network blip, and
    killing a swarm that is nine-tenths finished because one HTTPS call timed out
    would be worse than the outage.
    """
    if not cmd_id:
        return None
    try:
        r = api_request("/lease", method="POST", data={"id": int(cmd_id)},
                        timeout=timeout)
    except Exception:
        return None
    if not isinstance(r, dict):
        return None
    if r.get("renewed"):
        return True
    return False


class LeaseKeeper:
    """Keeps a long-running command's claim alive, on a background thread.

    WHY THIS EXISTS (Phase 11):
    Both Worker reapers fail a claim nobody has vouched for in claim_stale_secs
    (300 s) — cronTick's */5 sweep and reapStaleClaims(). A Swarm v1.0 mission
    holds ONE command row for up to the engine's own deadline (2400 s), so without
    a renewal the */5 cron fails the row mid-flight: the operator is told "Daemon
    restarted mid-command", the ⏳ and 🔌 are deleted underneath a live run, and —
    because /ack's UPDATE is a compare-and-swap on status IN ('pending','claimed')
    — the real ack later misses, so maybeAutoShutdown() never runs and an
    `--oneshot` swarm leaves the node burning quota instead of powering off.

    The renewal moves claimed_at forward, which is the field both reapers read. The
    interval is deliberately well inside the window: two consecutive missed
    renewals still leave margin before the sweep fires.

    `on_lost` is called when the server says the claim is gone, so the caller can
    stop the work instead of finishing it for an ack nobody will accept.
    """

    def __init__(self, cmd_id, interval=None, on_lost=None):
        self.cmd_id = int(cmd_id or 0)
        self.interval = float(interval or LEASE_RENEW_SECS)
        self.on_lost = on_lost
        self.aborted = False
        self.lost_status = ""
        self.renewals = 0
        self.unknown = 0
        self._stop = threading.Event()
        self._thread = None

    def _loop(self):
        # Event.wait rather than sleep: stop() must not have to wait out a full
        # interval, or the daemon's shutdown path stalls on a thread that is
        # renewing a claim for a command that has already been acked.
        while not self._stop.wait(self.interval):
            verdict = renew_lease(self.cmd_id)
            if verdict is True:
                self.renewals += 1
            elif verdict is False:
                self.aborted = True
                try:
                    if self.on_lost:
                        self.on_lost()
                except Exception:
                    pass
                return
            else:
                self.unknown += 1

    def start(self):
        if not self.cmd_id:
            return self
        self._thread = threading.Thread(target=self._loop, daemon=True)
        self._thread.start()
        return self

    def stop(self):
        self._stop.set()
        t = self._thread
        if t is not None:
            try:
                t.join(timeout=3)
            except Exception:
                pass
        self._thread = None
        return {"renewals": self.renewals, "aborted": self.aborted,
                "unknown": self.unknown}


class PersistentPtyShell:
    """Persistent Bash session over a native Linux kernel PTY."""

    def __init__(self):
        self.master_fd = None
        self.proc = None
        self.buf = ""
        self._write_runner()
        self.start()

    def _write_runner(self):
        with open(RUNNER_SCRIPT, "w") as f:
            f.write(
                "#!/bin/bash\n"
                'printf "\\n@@C2S:%s@@\\n" "$1"\n'
                f". {CMD_SCRIPT}\n"
                "__c2_ec=$?\n"
                f"pwd > {CWD_FILE}\n"
                'printf "\\n@@C2E:%s:%d@@\\n" "$1" "$__c2_ec"\n'
            )
        os.chmod(RUNNER_SCRIPT, 0o755)

    def _disable_echo(self, fd):
        try:
            attrs = termios.tcgetattr(fd)
            attrs[3] = attrs[3] & ~termios.ECHO
            termios.tcsetattr(fd, termios.TCSANOW, attrs)
        except Exception:
            pass

    def start(self):
        self.close()
        master_fd, slave_fd = pty.openpty()
        try:
            winsize = struct.pack("HHHH", 40, 120, 0, 0)
            fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, winsize)
            self._disable_echo(slave_fd)
        except Exception:
            pass

        # _active_workdir(), not get_cwd(): the PTY must START in the project the
        # operator selected, even across a daemon restart, or the first shell
        # command after a cold boot runs in the repo and looks like the switch was
        # ignored.
        cwd = _active_workdir()
        env = os.environ.copy()
        env["TERM"] = "xterm-256color"
        env["PS1"] = ""
        env["PROMPT_COMMAND"] = ""

        # ---- Unified VPS (Phase 3) -------------------------------------
        # The child is spawned as `bash --norc --noprofile`, which means
        # /etc/profile.d/* is NEVER sourced. Anything the VPS image relies on
        # being on PATH (opencode lives in /root/.opencode/bin) or being in the
        # environment has to be injected here, or the Telegram user sees a
        # different machine than an ssh session does.
        _extra_path = "/root/.opencode/bin:/usr/local/sbin:/usr/local/bin"
        _cur = env.get("PATH", "/usr/local/bin:/usr/bin:/bin")
        for _p in reversed(_extra_path.split(":")):
            if _p and _p not in _cur.split(":"):
                _cur = _p + ":" + _cur
        env["PATH"] = _cur
        # Make the limits visible to anything that shells out of the PTY.
        env["C2_UNIFIED_VPS"] = "1"

        # ---- DEFECT 4: nofile/nproc must be 65535 in EVERY Telegram command
        # runArgs only raises the container-level cap; the soft limit inside a
        # freshly exec'd shell is 1024 unless we say otherwise. setrlimit in the
        # parent is inherited by the child across fork/exec, so the PTY (and
        # everything the user runs in it) gets 65535/65535.
        try:
            resource.setrlimit(resource.RLIMIT_NOFILE, (65535, 65535))
        except Exception:
            try:
                _soft, _hard = resource.getrlimit(resource.RLIMIT_NOFILE)
                resource.setrlimit(resource.RLIMIT_NOFILE, (_hard, _hard))
            except Exception:
                pass
        try:
            resource.setrlimit(resource.RLIMIT_NPROC, (65535, 65535))
        except Exception:
            pass

        self.proc = subprocess.Popen(
            ["/bin/bash", "--noediting", "--norc", "--noprofile"],
            stdin=slave_fd,
            stdout=slave_fd,
            stderr=slave_fd,
            cwd=cwd,
            env=env,
            start_new_session=True,
            close_fds=True,
        )
        os.close(slave_fd)
        self.master_fd = master_fd
        self.buf = ""

    def close(self):
        if self.proc is not None:
            try:
                os.killpg(os.getpgid(self.proc.pid), signal.SIGKILL)
            except Exception:
                try:
                    self.proc.kill()
                except Exception:
                    pass
            try:
                self.proc.wait(timeout=1)
            except Exception:
                pass
            self.proc = None
        if self.master_fd is not None:
            try:
                os.close(self.master_fd)
            except Exception:
                pass
            self.master_fd = None

    def read_available(self):
        if self.master_fd is None:
            return False
        got_data = False
        while True:
            try:
                r, _, _ = select.select([self.master_fd], [], [], 0)
                if not r:
                    break
                chunk = os.read(self.master_fd, 8192)
                if not chunk:
                    break
                self.buf += chunk.decode("utf-8", errors="replace")
                got_data = True
                if len(self.buf) > 200000:
                    self.buf = self.buf[-100000:]
            except OSError:
                break
        return got_data

    def start_command(self, cmd_id, cmd_text):
        if self.proc is None or self.proc.poll() is not None:
            self.start()
        self._disable_echo(self.master_fd)
        self.read_available()
        self.buf = ""
        with open(CMD_SCRIPT, "w") as f:
            f.write(cmd_text + "\n")
        cmd_line = f". {RUNNER_SCRIPT} {cmd_id}\n"
        os.write(self.master_fd, cmd_line.encode("utf-8"))

    def extract_status(self, cmd_id):
        """Return (finished, exit_code, body).

        Marker handling is CRLF-tolerant and consumes the marker plus its
        trailing newline, so no marker fragment can ever reach the user.
        """
        body = self.buf

        m_start = start_re(cmd_id).search(body)
        if m_start:
            body = body[m_start.end():]

        m_end = end_re(cmd_id).search(body)
        if m_end:
            ec = int(m_end.group(1))
            output = body[: m_end.start()]
            return True, ec, output

        if self.proc is not None and self.proc.poll() is not None:
            time.sleep(0.05)
            self.read_available()
            body = self.buf
            m_start = start_re(cmd_id).search(body)
            if m_start:
                body = body[m_start.end():]
            m_end = end_re(cmd_id).search(body)
            if m_end:
                body = body[: m_end.start()]
            ec = self.proc.returncode if self.proc.returncode is not None else 1
            self.start()
            return True, ec, body

        return False, None, body

    def send_input(self, text):
        if self.master_fd is not None:
            os.write(self.master_fd, (text + "\n").encode("utf-8"))
            self.buf += text + "\n"

    def send_key(self, key_name):
        if self.master_fd is None:
            return
        k = key_name.strip()
        key_map = {
            "Enter": b"\n", "Space": b" ", "Tab": b"\t",
            "Esc": b"\x1b", "Escape": b"\x1b",
            "C-c": b"\x03", "Ctrl+C": b"\x03",
            "C-d": b"\x04", "Ctrl+D": b"\x04",
            "C-z": b"\x1a", "Ctrl+Z": b"\x1a",
            "Up": b"\x1b[A", "Down": b"\x1b[B",
            "Right": b"\x1b[C", "Left": b"\x1b[D",
        }
        raw = key_map.get(k, k.encode("utf-8"))
        os.write(self.master_fd, raw)

    def reap_group(self, cmd_id):
        """Hard-kill everything this command spawned, then report what died.

        /kill used to only post a cancel ack and forget the job -- the PTY and all
        its children kept running. SIGINT via cancel() is not enough either: a
        detached `sleep 120 &` ignores it.

        THE BUG THIS FIXES: reap_group used to signal only the PTY's *foreground*
        process group. Inside an interactive, job-control shell every `a & ... & b`
        gets its OWN process group, so `killpg(foreground)` reached at most the
        `wait` builtin's group and left every real child alive -- measured:
        `sh -c 'sleep 120 & sleep 120 & sleep 120 & wait'` followed by /kill left
        4 sleep processes running.

        The PTY shell is started with start_new_session=True, so it is a SESSION
        LEADER and every job it spawns stays in that session (jobs only leave it by
        calling setsid themselves). Reaping by SID therefore reaches all of them,
        including setsid-detached grandchildren via the descendant walk.
        """
        me = os.getpid()

        def _targets():
            """pids belonging to this shell's session, plus all its descendants."""
            root_sid = None
            try:
                root_sid = os.getsid(self.proc.pid) if self.proc else None
            except Exception:
                root_sid = None
            found = set()
            try:
                out = subprocess.run(["ps", "-eo", "pid=,ppid=,pgid=,sid=,stat="],
                                     capture_output=True, text=True, timeout=10).stdout
            except Exception:
                return found
            rows = []
            for line in out.splitlines():
                parts = line.split()
                if len(parts) < 4:
                    continue
                try:
                    rows.append((int(parts[0]), int(parts[1]), int(parts[2]), int(parts[3])))
                except ValueError:
                    continue
            by_ppid = {}
            for pid, ppid, _pg, _sd in rows:
                by_ppid.setdefault(ppid, []).append(pid)
            for pid, _ppid, _pg, sid in rows:
                if pid == me:
                    continue
                # same session as the PTY shell => spawned by the user's command
                if root_sid and sid == root_sid:
                    found.add(pid)
            # descendant walk from the shell itself (catches setsid escapees)
            stack = [self.proc.pid] if self.proc else []
            while stack:
                cur = stack.pop()
                for kid in by_ppid.get(cur, []):
                    if kid != me and kid not in found:
                        found.add(kid)
                    stack.append(kid)
            found.discard(me)
            return found

        pids = list(_targets())

        # Two passes: SIGTERM for a clean exit, then SIGKILL for anything still
        # standing. Re-scan between passes because a dying process can fork.
        for sig, pause in ((signal.SIGTERM, 0.4), (signal.SIGKILL, 0.5)):
            for pid in pids:
                try:
                    os.kill(pid, sig)
                except ProcessLookupError:
                    pass
                except Exception:
                    pass
            time.sleep(pause)
            if sig is signal.SIGTERM:
                pids = list(set(pids) | _targets())

        # Also signal the PTY's own group; harmless if already empty.
        try:
            pgrp = os.getpgid(self.proc.pid) if self.proc else None
            if pgrp and pgrp > 1:
                os.killpg(pgrp, signal.SIGKILL)
        except Exception:
            pass

        # Verify they are actually gone rather than assuming the signal landed.
        time.sleep(0.4)
        alive = []
        for pid in set(pids) | _targets():
            try:
                os.kill(pid, 0)
                alive.append(pid)
            except Exception:
                pass
        return pids, alive

    def cancel(self, cmd_id):
        if self.master_fd is not None:
            try:
                os.write(self.master_fd, b"\x03")
                pgrp = termios.tcgetpgrp(self.master_fd)
                os.killpg(pgrp, signal.SIGINT)
            except Exception:
                pass
        deadline = time.time() + 1.2
        while time.time() < deadline:
            time.sleep(0.05)
            self.read_available()
            done, ec, out = self.extract_status(cmd_id)
            if done:
                return ec, out
        _, _, partial = self.extract_status(cmd_id)
        try:
            os.remove(CWD_FILE)
        except Exception:
            pass
        self.start()   # respawns at the workspace, not the cancelled job's cwd
        return 130, partial


# =============================================================================
# PHASE 10 CLAUSE 2 — PROJECTS
# =============================================================================
def _discover_projects():
    """Every directory under /workspaces, as the Worker stores it.

    The node is the authority: only here can a directory actually be stat'ed. The
    Worker switches active_workdir optimistically so the operator gets an instant
    card, then overwrites it from this report.
    """
    out = []
    try:
        names = sorted(os.listdir(WORKSPACES_ROOT))
    except Exception as e:
        print(f"[c2] project scan failed: {e}", flush=True)
        return out
    for nm in names:
        if nm.startswith(".") or not PROJECT_SLUG_RE.match(nm):
            continue
        p = os.path.join(WORKSPACES_ROOT, nm)
        if not os.path.isdir(p):
            continue
        out.append({"name": nm, "path": p,
                    "git": os.path.isdir(os.path.join(p, ".git"))})
    return out


def _report_projects(cmd_id, note="", active=None):
    """Ack with kind:projects so the Worker renders the interactive card."""
    post_ack({
        "id": cmd_id,
        "kind": "projects",
        "status": "completed",
        "projects": _discover_projects(),
        "active_workdir": active or _active_workdir(),
        "note": note or "",
    })


def _cd_pty(shell, path):
    """Move the live PTY into `path` so shell commands follow the switch."""
    try:
        # Quoted, and only ever a path this function has already validated.
        shell.send_input("cd %s" % _shq(path))
        return True
    except Exception as e:
        print(f"[c2] cd to {path} failed: {e}", flush=True)
        return False


def _shq(v):
    """Single-quote a value for the shell. Never interpolates."""
    return "'" + str(v).replace("'", "'\\''") + "'"


def _project_slug(name):
    """A legal project name, or "".

    The regex on its own is NOT the guard: `[A-Za-z0-9._-]+` happily matches "."
    and "..", and a clone destination of /workspaces/.. is /workspaces. Every
    caller used to repeat `... or name in (".", "..")` by hand, which is how
    _proj_clone ended up missing it -- it validated the repo name but forgot the
    dot check, so `proj:clone:octocat/..` resolved to the parent directory. One
    helper, mirroring projectSlug() in worker.js, so the two sides cannot drift.
    """
    t = (name or "").strip()
    if not t or len(t) > 64 or t in (".", ".."):
        return ""
    return t if PROJECT_SLUG_RE.match(t) else ""


def _proj_create(name):
    """mkdir + git init under /workspaces. Returns (ok, message, path)."""
    name = (name or "").strip()
    if not _project_slug(name):
        return False, f"refusing '{name}': a project name must match [A-Za-z0-9._-] (max 64)", ""
    path = os.path.join(WORKSPACES_ROOT, name)
    real = os.path.realpath(path)
    if not _under_workspaces(real):
        return False, "refusing a path that resolves outside /workspaces", ""
    existed = os.path.isdir(path)
    try:
        os.makedirs(path, exist_ok=True)
    except Exception as e:
        return False, f"mkdir failed: {e}", ""
    if os.path.isdir(os.path.join(path, ".git")):
        return True, ("already a git repository" if existed else "created (git already initialised)"), path
    try:
        r = subprocess.run(["git", "init", "-q"], cwd=path,
                           capture_output=True, text=True, timeout=120)
    except Exception as e:
        return False, f"git init failed: {e}", path
    if r.returncode != 0:
        return False, f"git init failed: {(r.stderr or r.stdout).strip()[:200]}", path
    return True, ("already existed; git initialised" if existed else "created and git init'd"), path


def _proj_clone(spec):
    """Clone owner/repo (or a github URL) into /workspaces/<repo>.

    The credential is taken from the NODE's environment and redacted out of every
    message, so a token can never arrive through Telegram or leave through it.
    """
    spec = (spec or "").strip().rstrip("/")
    m = re.match(r"^(?:https?://)?(?:www\.)?github\.com/([A-Za-z0-9._-]+)/([A-Za-z0-9._-]+?)(?:\.git)?$",
                 spec, re.I)
    if m:
        owner, repo = m.group(1), m.group(2)
    elif re.fullmatch(r"[A-Za-z0-9._-]+/[A-Za-z0-9._-]+", spec):
        owner, repo = spec.split("/", 1)
    else:
        return False, f"not a repo I can clone: {spec[:120]} (send owner/repo or a github.com URL)", ""
    if not _project_slug(repo):
        return False, f"refusing repo name '{repo[:64]}': must match [A-Za-z0-9._-] (max 64)", ""
    dest = os.path.join(WORKSPACES_ROOT, repo)
    if os.path.exists(dest):
        return False, f"{dest} already exists — switch to it instead", ""
    tok = (os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
           or os.environ.get("C2_GIT_TOKEN") or "")
    url = f"https://github.com/{owner}/{repo}.git"
    if tok:
        url = f"https://x-access-token:{tok}@github.com/{owner}/{repo}.git"
    try:
        r = subprocess.run(["git", "clone", "--quiet", url, dest],
                           capture_output=True, text=True, timeout=900)
    except Exception as e:
        if tok:
            e = str(e).replace(tok, "<token>")
        return False, f"clone failed: {str(e)[:300]}", ""
    if r.returncode != 0:
        err = (r.stderr or r.stdout).strip()
        if tok:
            err = err.replace(tok, "<token>")
        # A failed clone can leave a half-written directory behind, which would
        # then block every retry with "already exists".
        try:
            if os.path.isdir(dest) and not os.listdir(dest):
                os.rmdir(dest)
        except Exception:
            pass
        return False, f"clone failed: {err[:300]}", ""
    return True, f"cloned {owner}/{repo}", dest


def _git_summary():
    """Branch, status -sb, last commit and diff --stat for the active project."""
    d = _active_workdir()
    if not os.path.isdir(os.path.join(d, ".git")):
        return f"🔀 <b>Git</b> — <code>{_html_escape(d)}</code>\n\n<i>Not a git repository.</i>"

    def g(*a):
        try:
            r = subprocess.run(["git"] + list(a), cwd=d, capture_output=True,
                               text=True, timeout=60)
            return (r.stdout or r.stderr).strip()
        except Exception as e:
            return f"(git {a[0] if a else ''} failed: {e})"

    branch = g("rev-parse", "--abbrev-ref", "HEAD") or "(no commits yet)"
    last = g("log", "-1", "--oneline") or "(no commits yet)"
    sb = g("status", "-sb")
    diff = g("diff", "--stat")
    ahead = 0
    try:
        ahead = int(g("rev-list", "--count", "@{u}..HEAD") or 0)
    except Exception:
        ahead = 0
    lines = [
        f"🔀 <b>Git</b> — <code>{_html_escape(d)}</code>",
        f"• <b>Branch:</b> <code>{_html_escape(branch)}</code>" +
        (f" <i>({ahead} unpushed)</i>" if ahead else ""),
        f"• <b>Last commit:</b> <code>{_html_escape(last[:120])}</code>",
        "",
        "<b>status -sb</b>",
        f"<pre>{_html_escape(sb[:1500] or '(clean)')}</pre>",
    ]
    if diff:
        lines += ["<b>diff --stat</b>", f"<pre>{_html_escape(diff[:1500])}</pre>"]
    else:
        lines.append("• <b>diff --stat:</b> <i>no unstaged changes</i>")
    return "\n".join(lines)


# =============================================================================
# PHASE 10 CLAUSE 3 — INSTANT HTTPS PREVIEW TUNNELS
# =============================================================================
# A quick tunnel is a PUBLIC url, so the port bounds and the exclusion list are a
# security control and not a nicety: exposing the ouc bridge (8080) would publish
# the control plane that drives this bot to anyone who guesses the subdomain.
CLOUDFLARED_BIN = "/usr/local/bin/cloudflared"
CLOUDFLARED_URL = ("https://github.com/cloudflare/cloudflared/releases/latest/"
                   "download/cloudflared-linux-amd64")
PREVIEW_DIR = "/tmp/c2_previews"
PREVIEW_PORT_MIN = 1024
PREVIEW_PORT_MAX = 65535
PREVIEW_INTERNAL_PORTS = {8080}
PREVIEW_EXCLUDE_PROCS = ("cloudflared", "sshd", "ouc")
PREVIEW_URL_TIMEOUT = 15.0

# port -> {"pid", "proc", "url", "log"}. Module scope: a tunnel started by one
# command has to be findable by a later `prev:stop`, and a local would die with
# the call that created it.
_PREVIEWS = {}


def _ensure_cloudflared():
    """Return (ok, path, message). Installs the binary if it is missing.

    Auto-installed rather than assumed: a node provisioned before this phase has no
    binary, and "/preview says command not found" is indistinguishable from a
    broken tunnel. The download is best-effort and its failure is reported, never
    swallowed.
    """
    if os.path.exists(CLOUDFLARED_BIN) and os.access(CLOUDFLARED_BIN, os.X_OK):
        return True, CLOUDFLARED_BIN, "installed"
    try:
        os.makedirs(os.path.dirname(CLOUDFLARED_BIN), exist_ok=True)
        r = subprocess.run(["curl", "-fsSL", "--retry", "2", "-o", CLOUDFLARED_BIN,
                            CLOUDFLARED_URL],
                           capture_output=True, text=True, timeout=240)
    except Exception as e:
        return False, CLOUDFLARED_BIN, f"could not download cloudflared: {e}"
    if r.returncode != 0:
        return False, CLOUDFLARED_BIN, (
            "cloudflared download failed: " + ((r.stderr or r.stdout).strip()[:200] or f"exit {r.returncode}"))
    try:
        os.chmod(CLOUDFLARED_BIN, 0o755)
    except Exception as e:
        return False, CLOUDFLARED_BIN, f"downloaded but could not chmod: {e}"
    if not os.access(CLOUDFLARED_BIN, os.X_OK):
        return False, CLOUDFLARED_BIN, "downloaded but not executable"
    return True, CLOUDFLARED_BIN, "installed now"


def _listening_ports():
    """User-space TCP listeners on this node, as [{port, addr, proc}]."""
    out = []
    try:
        r = subprocess.run("ss -tlnpH 2>/dev/null || ss -tlnp 2>/dev/null || "
                           "netstat -tlnp 2>/dev/null",
                           shell=True, capture_output=True, text=True, timeout=25)
    except Exception as e:
        print(f"[c2] port scan failed: {e}", flush=True)
        return out
    seen = set()
    for line in (r.stdout or "").splitlines():
        if "LISTEN" not in line:
            continue
        m = re.match(r"\s*LISTEN\s+\d+\s+\d+\s+(\S+):(\d+)\s+(\S+)\s*(.*)$", line)
        if not m:
            continue
        addr, port, _peer, procs = m.group(1), int(m.group(2)), m.group(3), m.group(4)
        if port in seen:
            continue
        seen.add(port)
        pm = re.search(r'\(\("([^"]+)"', procs)
        proc = pm.group(1) if pm else ""
        out.append({"port": port, "addr": addr, "proc": proc})
    return out


def _offerable_ports():
    """Listeners worth offering to expose: in range, and not the control plane."""
    res = []
    for p in _listening_ports():
        n = p["port"]
        if n < PREVIEW_PORT_MIN or n > PREVIEW_PORT_MAX:
            continue
        if n in PREVIEW_INTERNAL_PORTS:
            continue
        if any(x in (p.get("proc") or "") for x in PREVIEW_EXCLUDE_PROCS):
            continue
        res.append(p)
    return res


def _reap_preview(entry):
    """Kill the tunnel's whole process group and CONFIRM it is gone.

    start_new_session=True makes cloudflared a group leader; killing only the
    leader leaves children holding the port while the card claims the tunnel is
    stopped. "Stopped" has to mean the pid is actually gone, because that is the
    only thing the acceptance gate can verify after the fact.
    """
    return _kill_proc_group((entry or {}).get("proc"))


def _preview_start(port):
    """Start a quick tunnel for a loopback port. Returns (ok, message, url)."""
    # VALIDATE FIRST. This used to call _ensure_cloudflared() before checking the
    # port, so a request that was going to be refused anyway -- including :8080,
    # the control plane -- still downloaded a 60 MB binary from the internet first.
    # Refusing must be free and must have no side effects, or "we refuse to expose
    # that port" is not actually true by the time we say it.
    try:
        port = int(port)
    except Exception:
        return False, f"'{port}' is not a port number", ""
    if port < PREVIEW_PORT_MIN or port > PREVIEW_PORT_MAX:
        return False, f"port {port} is outside {PREVIEW_PORT_MIN}-{PREVIEW_PORT_MAX}", ""
    if port in PREVIEW_INTERNAL_PORTS:
        return False, f"port {port} is the control plane and must not be published", ""

    ok, cf, why = _ensure_cloudflared()
    if not ok:
        return False, why, ""

    prev = _PREVIEWS.get(port)
    if prev and prev.get("proc") is not None and prev["proc"].poll() is None:
        return True, prev.get("url") or "already running", prev.get("url") or ""
    if prev:
        _PREVIEWS.pop(port, None)

    try:
        os.makedirs(PREVIEW_DIR, exist_ok=True)
        log = os.path.join(PREVIEW_DIR, f"cf-{port}.log")
        # Truncated, not appended: a stale URL from a previous run of the same port
        # would be read back as this tunnel's address.
        lf = open(log, "wb", buffering=0)
        proc = subprocess.Popen(
            [cf, "tunnel", "--no-autoupdate", "--url", f"http://127.0.0.1:{port}"],
            stdout=lf, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
            start_new_session=True)
    except Exception as e:
        return False, f"could not start cloudflared: {e}", ""

    url = ""
    deadline = time.time() + PREVIEW_URL_TIMEOUT
    while time.time() < deadline:
        if proc.poll() is not None:
            break
        try:
            with open(log, "r", errors="replace") as f:
                data = f.read()
        except Exception:
            data = ""
        m = re.search(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com", data)
        if m:
            url = m.group(0)
            break
        time.sleep(0.4)

    if not url:
        rc = proc.poll()
        tail = ""
        try:
            with open(log, "r", errors="replace") as f:
                tail = f.read().strip()[-300:]
        except Exception:
            tail = ""
        _reap_preview({"proc": proc})
        return False, (f"cloudflared published no URL within {int(PREVIEW_URL_TIMEOUT)}s"
                       + (f" (exit {rc})" if rc is not None else "")
                       + (f": {tail}" if tail else "")), ""

    _PREVIEWS[port] = {"pid": proc.pid, "proc": proc, "url": url, "log": log}
    print(f"[c2] preview tunnel :{port} -> {url} (pid {proc.pid})", flush=True)
    return True, url, url


def _preview_stop(port):
    entry = _PREVIEWS.pop(port, None)
    if not entry:
        return False, f"no tunnel recorded for :{port}"
    gone = _reap_preview(entry)
    return gone, (f"stopped :{port}" + ("" if gone else " — WARNING the process survived SIGKILL"))


def _preview_stop_all():
    n = 0
    for port in sorted(list(_PREVIEWS.keys())):
        ok, _msg = _preview_stop(port)
        if ok:
            n += 1
    return n


def _preview_state():
    """What the card shows: live tunnels first, then ports worth exposing."""
    tunnels = []
    for port in sorted(_PREVIEWS.keys()):
        e = _PREVIEWS[port]
        proc = e.get("proc")
        alive = proc is not None and proc.poll() is None
        if not alive:
            # A tunnel that died on its own must not keep being advertised.
            _PREVIEWS.pop(port, None)
            continue
        tunnels.append({"port": port, "url": e.get("url") or "", "pid": e.get("pid") or 0})
    return {"tunnels": tunnels, "ports": _offerable_ports()}


def _report_previews(cmd_id, note=""):
    """Ack with kind:previews so the Worker renders the interactive card."""
    st = _preview_state()
    post_ack({
        "id": cmd_id,
        "kind": "previews",
        "status": "completed",
        "tunnels": st["tunnels"],
        "ports": st["ports"],
        "note": note or "",
    })


def get_tunnels():
    res = subprocess.run(
        "ss -tulpn 2>/dev/null | grep LISTEN || netstat -tulpn 2>/dev/null | grep LISTEN",
        shell=True, capture_output=True, text=True,
    )
    ports = res.stdout.strip() or "No active listening ports found."
    cs_name = os.environ.get("CODESPACE_NAME", "unknown")
    domain = os.environ.get("GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN", "app.github.dev")
    return (
        f"Active Listening Ports:\n{ports}\n\n"
        f"URL format: https://{cs_name}-<PORT>.{domain}"
    )


# =============================================================================
# GIT SELF-UPDATE (Phase 4)
# =============================================================================
_GIT_CRED_FILE = "/root/.git-credentials"


def _install_git_credential(token):
    """Persist a one-shot git credential, 0600, never logged."""
    try:
        with open(_GIT_CRED_FILE, "w", encoding="utf-8") as f:
            f.write(f"https://x-access-token:{token}@github.com\n")
        os.chmod(_GIT_CRED_FILE, 0o600)
        subprocess.run(["git", "config", "--global", "credential.helper", "store"],
                       capture_output=True, timeout=20)
    except Exception:
        pass


def _maybe_reexec(job_running):
    """Hand the process over to freshly-pulled code, but only when idle.

    execv keeps the PID, so guardian.py sees one continuous healthy process and
    never counts the handover as an exit. Doing this at the top of the loop
    (not mid-job) means no in-flight command is orphaned.
    """
    global PENDING_REEXEC
    if not PENDING_REEXEC or job_running or os.environ.get("C2_REEXEC_DONE"):
        return
    sha = PENDING_REEXEC
    PENDING_REEXEC = ""
    env2 = os.environ.copy()
    env2["C2_REEXEC_DONE"] = "1"
    print(f"[c2] re-exec onto {sha}", flush=True)
    try:
        sys.stdout.flush(); sys.stderr.flush()
    except Exception:
        pass
    os.execve(sys.executable,
              [sys.executable, os.path.join(WORKSPACE, "codespace_daemon.py")],
              env2)


def _git_sync():
    """Fetch + hard-reset the workspace to origin/main. Returns (ok, detail)."""
    try:
        env = os.environ.copy()
        env["GIT_TERMINAL_PROMPT"] = "0"
        subprocess.run(["git", "-C", WORKSPACE, "config", "credential.helper", "store"],
                       capture_output=True, timeout=20, env=env)
        # The credential rides on the job payload; write it before fetching so a
        # fresh Codespace can sync on the very first git: command.
        _tok = os.environ.get("C2_GIT_TOKEN", "")
        if _tok:
            _install_git_credential(_tok)
        f = subprocess.run(["git", "-C", WORKSPACE, "fetch", "--depth", "1", "origin", "main"],
                           capture_output=True, text=True, timeout=120, env=env)
        if f.returncode != 0:
            err = (f.stderr or "").strip()
            if "could not read Username" in err or "Authentication failed" in err:
                return False, ("no git credential yet — run any command with the "
                               "git: prefix first (e.g. 'git:git status')")
            return False, err[:300]
        before = subprocess.run(["git", "-C", WORKSPACE, "rev-parse", "--short", "HEAD"],
                                capture_output=True, text=True, timeout=20, env=env).stdout.strip()
        r = subprocess.run(["git", "-C", WORKSPACE, "reset", "--hard", "origin/main"],
                           capture_output=True, text=True, timeout=60, env=env)
        if r.returncode != 0:
            return False, (r.stderr or "").strip()[:300]
        after = subprocess.run(["git", "-C", WORKSPACE, "rev-parse", "--short", "HEAD"],
                               capture_output=True, text=True, timeout=20, env=env).stdout.strip()
        # New code landed: record the intent and hand over LATER, from the idle
        # top of the poll loop. Exec'ing here would drop the job that triggered
        # the sync and strand it in 'claimed'.
        if before != after:
            global PENDING_REEXEC
            PENDING_REEXEC = after
            print(f"[c2] pull moved HEAD {before} -> {after}; re-exec once idle",
                  flush=True)
        return True, f"{before} -> {after}"
    except Exception as e:
        return False, str(e)[:300]


# =============================================================================
# AI MODE (Phase 4) — opencode through opencode-unlimited (ouc)
# =============================================================================
# Profiled live on a disposable Codespace (2026-11-19), opencode 1.19.6:
#
#   opencode run --format json [-s SES_ID] "<prompt>"
#
# writes exactly three newline-delimited JSON events to stdout:
#   {"type":"step_start",  "sessionID":"ses_...","part":{...}}
#   {"type":"text",        "sessionID":"ses_...","part":{"text":"..."}}
#   {"type":"step_finish", "sessionID":"ses_...","part":{"reason":"stop"}}
# exit 0 on success. The answer is the concatenation of `part.text` over all
# `text` events. Multi-turn memory is carried by `-s <sessionID>` (verified:
# turn 1 stored TITAN-42, turn 2 returned TITAN-42).
#
# A quota wall is either a JSON error event or one of these two strings, which
# are the same signatures ouc itself uses (ouc.py WALL_PATTERNS):
PENDING_REEXEC = ""   # sha to hand over to once the loop is idle

WALL_SIGNATURES = ("free usage limit reached", "quotaexceeded")

DEFAULT_MODEL_ID = "opencode/beam-free"
OUC_BRIDGE = "http://127.0.0.1:8080"
OUC_STATE = "/tmp/bridge/ai_session.json"


def _load_ai_state():
    try:
        with open(OUC_STATE, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {"session_id": "", "turn_count": 0,
                "last_egress_ip": "", "last_backend": ""}


def _save_ai_state(state):
    """MERGE into the on-disk state; never replace it.

    This used to be `json.dump(state)`, i.e. a whole-file replace. Every caller
    that passed a partial dict then deleted every key it did not mention, and
    `_handle_ai_turn` passes exactly four (session_id, turn_count, last_egress_ip,
    last_backend) -- so each AI turn wiped `active_model` and the next turn ran on
    opencode's default instead of the operator's pick. Nothing logged it: the write
    succeeded, the file was valid JSON, and the model simply changed.
    """
    try:
        merged = _load_ai_state()
        merged.update(state or {})
        os.makedirs(os.path.dirname(OUC_STATE), exist_ok=True)
        tmp = OUC_STATE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(merged, f)
        os.replace(tmp, OUC_STATE)
    except Exception:
        pass


_OUC_CACHE = {"at": 0.0, "data": {}}
_OUC_TTL = float(os.environ.get("C2_OUC_STATUS_TTL", "20"))


def _ouc_status(force=False):
    """Live ouc status as a dict. Never raises; returns {} when unavailable.

    `ouc status --json` is NOT cheap: measured at ~5s wall on a healthy node
    (it queries the supervisor, both backends and the firewall). Because this
    daemon is single-threaded, calling it per AI turn blocked the entire ack
    loop for 5s per turn -- under an 8-command burst that starved the queue and
    made callbacks unresponsive, and a wedged `ouc` could have blocked a whole
    turn for 45s. So the result is memoised for _OUC_TTL and the subprocess
    timeout is short: a slow status degrades to stale data, never to a stall.
    """
    now = time.time()
    if not force:
        age = now - _OUC_CACHE["at"]
        if _OUC_CACHE["at"] and age < _OUC_TTL:
            return _OUC_CACHE["data"]
    data = {}
    try:
        out = subprocess.run(["ouc", "status", "--json"], capture_output=True,
                             text=True, timeout=8)
        if out.returncode == 0 and out.stdout.strip():
            data = json.loads(out.stdout)
    except Exception:
        # Keep the last known-good reading rather than dropping to {}: an egress
        # IP that is 30s stale is far more useful than a blank card.
        return _OUC_CACHE["data"] if _OUC_CACHE["at"] else {}
    _OUC_CACHE["at"] = now
    _OUC_CACHE["data"] = data
    return data


def _ouc_summary(force=False):
    st = _ouc_status(force=force)
    if not st:
        return {"egress_ip": "", "backend": "", "blacklisted": 0,
                "bridge": False, "session_id": "", "backends": {}, "mode": ""}
    bk = st.get("backends") or {}
    rot = st.get("rotation") or {}
    px = st.get("proxy") or {}
    return {
        "egress_ip": st.get("egress") or "",
        "backend": (bk.get("active") or "").lower(),
        # `backends` and `mode` are exposed raw for callers that must tell a
        # CONFIGURED mode apart from the currently-ACTIVE backend. `active` only
        # changes on the next rotation, so a mode switch that has already
        # persisted would otherwise read as a failure until traffic moved.
        "backends": bk,
        "mode": (st.get("mode") or "").lower(),
        "blacklisted": int(rot.get("blacklisted_blocks") or 0),
        "bridge": bool(px.get("bridge_open")),
        "session_id": "",
    }


# Variables that make opencode authenticate against GitHub Copilot instead of
# its own free model gateway. postStart runs with GITHUB_TOKEN exported by
# Codespaces, the daemon inherits it, and os.environ.copy() then hands it to
# opencode -- which switches to Copilot and fails with
# "Forbidden: unauthorized: not licensed to use Copilot" on every turn.
# Verified on the live box: GITHUB_TOKEN=... opencode run -> Copilot; unsetting
# it -> opencode/beam-free answers normally.
_AI_ENV_DROP = ("GITHUB_TOKEN", "GH_TOKEN", "GITHUB_PAT", "C2_GIT_TOKEN",
                "COPILOT_TOKEN", "GITHUB_COPILOT_TOKEN")


def _opencode_env():
    env = os.environ.copy()
    for k in _AI_ENV_DROP:
        env.pop(k, None)
    # Belt and braces: the CLI reads any GITHUB_*/GH_* credential pair.
    for k in [k for k in env if k.startswith(("GITHUB_", "GH_"))]:
        env.pop(k, None)
    env["PATH"] = "/root/.opencode/bin:" + env.get("PATH", "/usr/bin:/bin")
    # Route model traffic through the ouc bridge when it is up. HTTPS_PROXY is
    # stable across rotations by design — ouc swaps the backend underneath it.
    #
    # NOTE ON FAULT INJECTION (Phase 7): this function deliberately has NO
    # proxy hook. Earlier phases routed model traffic through a local TLS-
    # intercepting proxy (C2_PROXY_OVERRIDE) to fake a 429. That approach was
    # removed: `ouc` classifies a quota wall from its CHILD's output, so a
    # process-level shim triggers the real rotate/resume path without touching
    # the network. Intercepting TLS wedged the WARP tunnel on every run
    # (egress: unreachable, 280 s turns), which is exactly what removing it fixed.
    env.setdefault("TERM", "dumb")
    summ_bridge = _ouc_summary().get("bridge")
    if summ_bridge:
        env["HTTPS_PROXY"] = OUC_BRIDGE
        env["HTTP_PROXY"] = OUC_BRIDGE
        env["https_proxy"] = OUC_BRIDGE
        env["http_proxy"] = OUC_BRIDGE
    return env


def _parse_oc_events(stdout_text):
    """Return (answer, session_id, wall, error_text) from --format json output."""
    answer_parts = []
    session_id = ""
    wall = False
    error_text = ""
    for line in stdout_text.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            ev = json.loads(line)
        except Exception:
            # Non-JSON line: still useful as a wall signal / error text.
            low = line.lower()
            if any(sig in low for sig in WALL_SIGNATURES):
                wall = True
            if line.lower().startswith("error"):
                error_text = line[:400]
            continue
        if not isinstance(ev, dict):
            continue
        if ev.get("sessionID"):
            session_id = ev["sessionID"]
        etype = ev.get("type")
        if etype == "text":
            part = ev.get("part") or {}
            answer_parts.append(str(part.get("text") or ""))
        elif etype == "error":
            err = ev.get("error")
            msg = ""
            if isinstance(err, dict):
                msg = str(err.get("message") or (err.get("data") or {}).get("message") or "")
            else:
                msg = str(err or "")
            if any(sig in msg.lower() for sig in WALL_SIGNATURES):
                wall = True
            error_text = msg[:400] or error_text
    answer = "".join(answer_parts).strip()
    if not answer:
        # Phase 7.1: a RESUMED child may emit opencode's plain display text
        # rather than NDJSON (legacy opencode does not accept --format json on
        # the resume path until ouc is patched, and a future mode may stream
        # prose). Returning empty here is what made a successfully-recovered
        # turn look like a failure to the operator, so fall back to the text.
        answer = _plain_text_answer(stdout_text)
    return answer, session_id, wall, error_text


# Lines ouc/opencode print that are STATUS, not part of the model's answer.
_OUC_NOISE = (
    "ouc run —", "ouc run \u2014", "continuing the same session",
    "↻", "rotated in", "old block:", "new block:", "→ build",
    "Ready for the next task", "native event supervision",
)


def _is_banner(line):
    """`> build · beam-free` / `$ cmd` style chrome that opencode renders."""
    return bool(_re.match(r"^[>\$#]\s", line))


def _plain_text_answer(text):
    """Best-effort answer from non-JSON stdout, with ouc's own lines stripped.

    Only used when no NDJSON `text` event was found. It is deliberately
    conservative: ANSI escapes and known ouc status lines are removed, blank
    lines collapsed, and a wall/error line is never presented as an answer.
    """
    ansi = _re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
    kept = []
    for raw in str(text or "").splitlines():
        line = ansi.sub("", raw).strip()
        if not line:
            continue
        low = line.lower()
        if any(n.lower() in low for n in _OUC_NOISE):
            continue
        # A displayed error is not an answer.
        if any(sig in low for sig in WALL_SIGNATURES):
            continue
        if low.startswith("error") or '"type":"error"' in low.replace(" ", ""):
            continue
        if line.startswith("{"):
            continue
        if _is_banner(line):
            continue
        kept.append(line)
    return "\n".join(kept).strip()[:4000]


AI_STATE_MODEL = "active_model"


def _catalog_path():
    return "/tmp/bridge/model_catalog.json"


# =============================================================================
# PHASE 9.1 — the Worker is the authority on model, reasoning level and temp mode
# =============================================================================
# Everything the operator picks lives in D1 and is rendered by the Worker. The
# daemon used to keep its own copy of `active_model` in ai_session.json and never
# reconciled it, so the 🧠 picker was decorative: tapping a model changed the UI and
# the next turn ran whatever the file happened to hold. Reading the Worker's own
# /agent/clientstate makes one side authoritative and removes the drift class
# entirely, at the cost of one cached GET per turn.
THINK_LADDER = ("off", "minimal", "low", "medium", "high", "xhigh", "max")
MODEL_PROVIDER = os.environ.get("C2_MODEL_PROVIDER", "opencode")

_CLIENT_STATE = {"at": 0.0, "data": {}}
_CLIENT_STATE_TTL = float(os.environ.get("C2_CLIENT_STATE_TTL", "5"))


def _client_state(force=False):
    """The Worker's view of the UI, cached briefly. Never raises; {} when down.

    Cached rather than fetched per call because a single AI turn reads it several
    times (model, thinking level, temp mode) and each read would otherwise be a
    round trip to the Worker mid-turn.
    """
    now = time.time()
    if not force and _CLIENT_STATE["data"] and (now - _CLIENT_STATE["at"]) < _CLIENT_STATE_TTL:
        return _CLIENT_STATE["data"]
    data = {}
    try:
        r = api_request("/agent/clientstate", method="GET")
        if isinstance(r, dict) and r.get("ok"):
            data = r
    except Exception:
        data = {}
    _CLIENT_STATE["at"] = now
    _CLIENT_STATE["data"] = data
    return data


def _variants_for(model_id):
    """The reasoning levels a model publishes, from the cached live catalog.

    Returns None when UNKNOWN (no catalog, or the model is not in it) and [] when
    the model is known to publish none. The distinction matters: unknown must not
    disable reasoning, and known-empty must not invent a level.
    """
    if not model_id:
        return None
    try:
        with open(_catalog_path(), "r", encoding="utf-8") as f:
            cat = json.load(f)
    except Exception:
        return None
    if not isinstance(cat, list):
        return None
    for e in cat:
        if isinstance(e, dict) and e.get("id") == model_id:
            # The ids-only fallback writes variants: [] alongside this marker.
            # Reading the [] literally reported "this model publishes no reasoning
            # variants", which clamps every level to off and silently disables the
            # 💭 stream for the whole fleet -- the opposite of "we do not know".
            if e.get("variants_unknown"):
                return None
            v = e.get("variants")
            if isinstance(v, list):
                return [str(x) for x in v]
            return []
        if isinstance(e, str) and e == model_id:
            return None          # pre-9.1 catalog: ids only, variants unknown
    return None


def _thinking_flags(model=None):
    """(send_thinking, variant) for this turn — Clause 1's binding flag matrix.

    Measured live on opencode 1.19.6 (docs/PHASE9.1_AUDIT.md):
        neither flag             -> 0 reasoning parts
        --variant high           -> 0   (the level alone changes nothing visible)
        --thinking               -> 1
        --thinking --variant high-> 1-3
    So a level must be sent as BOTH flags and `off` must send NEITHER. Phase 9
    always sent a bare `--thinking`, which is why the level an operator picked in
    the UI had no effect whatsoever on the box.

    C2_NO_THINKING=1 is a hard off switch and C2_THINKING_VARIANT is an on-box
    override, so a regression can be bisected without touching D1.
    """
    if os.environ.get("C2_NO_THINKING", "").strip().lower() in ("1", "true", "yes"):
        return (False, "")
    lvl = os.environ.get("C2_THINKING_VARIANT", "").strip().lower()
    src = "env"
    if not lvl:
        lvl = str(_client_state().get("thinking_level") or "").strip().lower()
        src = "worker"
    if lvl in ("", "off", "none", "disabled"):
        return (False, "")
    if lvl not in THINK_LADDER:
        print(f"[c2] ignoring unknown thinking level {lvl!r} from {src}", flush=True)
        return (False, "")
    if not model:
        # opencode is choosing the model, so nobody knows which variants it
        # publishes. --thinking alone still produces reasoning (matrix row 3);
        # guessing a --variant risks the whole turn being rejected.
        return (True, "")
    known = _variants_for(model)
    if known is not None and lvl not in known:
        print(f"[c2] {model} publishes no variant {lvl!r} (has {known or 'none'}); "
              f"omitting the reasoning flags", flush=True)
        return (False, "")
    return (True, lvl)


# Phase 10 Clause 4. The exact wrapper the model sees. Split out as a pure
# function for the same reason _turn_argv was: a contract that can only be
# observed by spawning ouc and reading a model's answer is a contract nobody can
# actually test, and the self-test has to be able to prove that dropping the pin
# is caught.
PIN_HEADER = "[Pinned Operator Instructions]"
REQUEST_HEADER = "[Operator Request]"


def _compose_prompt(raw, pinned):
    """The prompt actually handed to the model.

    An EMPTY pin must return the raw prompt unchanged -- byte for byte. Wrapping
    every turn in headers whether or not anything is pinned would put
    "[Operator Request]:" in front of a plain question forever, and a model that
    echoes its input would start showing the operator scaffolding they never wrote.

    The pin is prepended to the PROMPT, not injected into the ack: the operator's
    own message stays exactly what they typed, so the chat never shows them text
    they did not send.
    """
    raw = "" if raw is None else str(raw)
    pinned = "" if pinned is None else str(pinned).strip()
    if not pinned:
        return raw
    return "%s:\n%s\n\n%s:\n%s" % (PIN_HEADER, pinned, REQUEST_HEADER, raw)


def _turn_argv(prompt, session_id="", model=None):
    """Build the `ouc run` argv. Returns (argv, model, thinking_used).

    Split out of _run_ouc on purpose. The reasoning flags are Clause 1's whole
    contract -- `--variant` alone produces ZERO reasoning parts, `--thinking` alone
    produces one, both together produce the stream, and `off` must omit both -- and
    a contract that can only be observed by spawning a subprocess and parsing its
    output is a contract nobody can actually test. As a pure function of
    (model, level) it is asserted directly, and the self-test can prove that a
    regression to Phase 9's unconditional `--thinking` is caught.

    `model=None` means "use the operator's selection". An explicit value -- only
    the fallback retry passes one -- overrides it FOR THIS CALL and writes no
    state, which is the point: see _handle_ai_turn.
    """
    model = model if model is not None else _active_model()
    argv = ["ouc", "run", "--"]
    if model:
        argv += ["-m", model]
    if session_id:
        argv += ["-s", session_id]
    argv += ["--format", "json"]
    # Phase 9: `--thinking` is what makes opencode PRINT `reasoning` parts.
    # Measured live on 1.19.6 (docs/PHASE9_STREAM_AND_THOUGHTS.md §1.8): the same
    # model on the same prompt emits ZERO reasoning events without this flag, and
    # `--variant high` alone does not help either — yet the store still holds the
    # reasoning, so the model DID think and only the display was suppressed.
    # Without this flag a v9.0 💭 bubble is impossible, no matter how good the
    # parser is. `.devcontainer/patch_ouc.py` re-applies it on the post-rotation
    # resume argv exactly as it already does for `--format`, or every recovery leg
    # would silently lose its thoughts.
    #
    # Phase 9.1 Clause 1: the level is bound as BOTH flags or as NEITHER. The
    # above still holds, but `--thinking` is no longer unconditional: `off` is a
    # real operator choice now, and a bare `--variant` was measured to do nothing.
    think, variant = _thinking_flags(model=model)
    if think:
        argv += ["--thinking"]
    if variant:
        argv += ["--variant", variant]
    argv += [prompt]
    # What was actually bound, reported in the ack so the Worker's egress header
    # can show it and a mismatch with the stored level is visible rather than
    # inferred from missing 💭 bubbles.
    return argv, model, (variant or "off")


def _parse_models_verbose(text):
    """Parse `opencode models <provider> --verbose`.

    The output is a bare `provider/model` header line followed by a pretty-printed
    JSON object, repeated. Splitting on braces alone is not enough -- the object
    nests -- so the block is accumulated until the brace depth returns to zero.
    """
    out, cur, buf, depth, started = [], "", [], 0, False
    for raw in (text or "").splitlines():
        line = raw.rstrip()
        if not started:
            t = line.strip()
            if t and not t.startswith("{") and "/" in t and " " not in t:
                cur, buf, depth, started = t, [], 0, True
            continue
        buf.append(line)
        depth += line.count("{") - line.count("}")
        if depth <= 0 and any("{" in b for b in buf):
            try:
                j = json.loads("\n".join(buf))
            except Exception:
                j = None
            if isinstance(j, dict):
                out.append({"id": cur, "raw": j})
            cur, buf, depth, started = "", [], 0, False
    return out


def _model_entry(parsed):
    """Reduce one verbose model record to what the Worker's picker needs."""
    raw = parsed.get("raw") or {}
    variants = raw.get("variants") or {}
    levels = [str(k) for k in variants.keys()] if isinstance(variants, dict) else []
    # Ladder order, not the catalog's, so two dumps of the same model compare
    # equal; "none" is opencode's spelling of "no reasoning" and is dropped.
    levels = [l for l in THINK_LADDER if l in levels and l != "off"]
    cost = raw.get("cost") or {}
    return {
        "id": parsed.get("id") or "",
        "variants": levels,
        "provider": str(raw.get("providerID") or ""),
        "cost_input": cost.get("input"),
        "reasoning": bool((raw.get("capabilities") or {}).get("reasoning")),
    }


def _model_is_runnable(e):
    """Free models from the configured provider only.

    A bare `opencode models` lists 46 ids on this node, 36 of them
    `github-copilot/*` that the account cannot run at all. Offering those in the
    picker produced a model that failed on the first turn with a provider/auth
    error -- a UI that lists something is a promise that it works.
    """
    if not e.get("id"):
        return False
    if e.get("provider") and e["provider"] != MODEL_PROVIDER:
        return False
    if not e["id"].startswith(MODEL_PROVIDER + "/"):
        return False
    ci = e.get("cost_input")
    return ci is None or float(ci or 0) == 0.0


def _delete_session(sid):
    """Delete one opencode session from disk, natively.

    opencode 1.19.6 keeps everything in a single SQLite file
    (/root/.local/share/opencode/opencode.db) -- there is no `storage/` or
    `project/` directory to prune by hand, and hand-deleting `session` rows would
    orphan the `message`, `part`, `todo` and `event` rows keyed on session_id.
    The CLI is the only correct way, so a Temporary Session can actually promise
    "zero trace left behind".
    """
    sid = str(sid or "").strip()
    if not sid:
        return {"ok": False, "error": "no session id"}
    try:
        r = subprocess.run(["opencode", "session", "delete", sid],
                           capture_output=True, text=True, timeout=120,
                           env=_opencode_env())
    except Exception as e:
        return {"ok": False, "error": str(e)[:160]}
    detail = ((r.stderr or "") + " " + (r.stdout or "")).strip()[:300]
    return {"ok": r.returncode == 0, "rc": r.returncode, "detail": detail}


def _discover_models():
    """The runnable model catalog, WITH the reasoning variants each one publishes.

    `opencode models` is the only authoritative source -- the list changes as
    upstream ships new models -- so it is read rather than hardcoded. Two things
    changed in Phase 9.1:

      * it is filtered. The bare listing returns 46 ids on this node and 36 of them
        are `github-copilot/*` this account cannot run, so the picker offered
        models whose first turn failed with a provider/auth error.
      * it carries `variants`. The 💭 selector can only offer levels a model
        actually publishes, and `opencode models` (no --verbose) does not say.

    Returns a list of {"id", "variants"} dicts; [] on failure, so the D1 seed
    stands and a transient opencode problem cannot empty the operator's picker.
    """
    env = _opencode_env()
    entries = []
    try:
        r = subprocess.run(["opencode", "models", MODEL_PROVIDER, "--verbose"],
                           capture_output=True, text=True, timeout=120, env=env)
        entries = [_model_entry(p) for p in _parse_models_verbose(r.stdout or "")]
    except Exception as e:
        print(f"[c2] verbose model discovery failed: {e}", flush=True)
        entries = []

    if not entries:
        # Fall back to the bare listing rather than losing the catalog. Ids only,
        # so variants stay UNKNOWN (None in the Worker's terms) and the 💭 selector
        # keeps whatever it already had instead of clamping every model to off.
        try:
            r = subprocess.run(["opencode", "models"], capture_output=True,
                               text=True, timeout=90, env=env)
            lines = [l.strip() for l in (r.stdout or "").splitlines() if l.strip()]
        except Exception:
            return []
        entries = [{"id": l, "variants": [], "provider": l.split("/")[0],
                    "cost_input": None, "reasoning": False, "variants_unknown": True}
                   for l in lines if "/" in l and " " not in l]

    models = []
    for e in entries:
        if not _model_is_runnable(e):
            continue
        m = {"id": e["id"], "variants": e.get("variants") or []}
        if e.get("variants_unknown"):
            m["variants_unknown"] = True
        models.append(m)

    kept = len(models)
    print(f"[c2] model catalog: {kept} runnable of {len(entries)} listed "
          f"(provider={MODEL_PROVIDER}, free only)", flush=True)
    try:
        with open(_catalog_path(), "w", encoding="utf-8") as f:
            json.dump(models, f)
    except Exception:
        pass
    return models


def _active_model():
    """The model to pass with -m. Empty means 'let opencode choose'.

    The WORKER is authoritative: it owns the picker, the catalog and the clamp, and
    its /ack handler is forbidden from writing active_model back. Reading the local
    file first is what made the picker decorative -- the daemon kept serving
    whatever ai_session.json happened to hold. The file remains the fallback for
    the window before the first clientstate read succeeds, and for running the
    daemon against no Worker at all.
    """
    m = str(_client_state().get("active_model") or "").strip()
    if m:
        return m
    st = _load_ai_state()
    return (st.get(AI_STATE_MODEL) or "").strip()


def _set_active_model(model):
    st = _load_ai_state()
    st[AI_STATE_MODEL] = model
    _save_ai_state(st)
    return model


# Markers ouc prints on its own stream when it acts on a quota wall. These are the
# exact strings from ouc 2.6.5's _managed_native_loop / rotate_until_healthy, and
# they are the ONLY reliable signal that ouc (not opencode, not this daemon) has
# decided a wall happened. Watching them is what lets the anchor update live.
OUC_WALL_MARKERS = (
    "continuing the same session",      # ↻ continuing the same session on <block> (resume N)
    "rotate-keys",
    "registration delete",
    "registration new",
    "no verified working block",
    "quota recovery budget exhausted",
)
OUC_ROTATE_MARKERS = ("rotate-keys", "registration", "psiphon", "hop", "continuing the same session")


# =============================================================================
# PHASE 9 (v9.0) — CHRONOLOGICAL SEPARATE-BUBBLE EVENT STREAM
# =============================================================================
# Everything below was measured live on opencode 1.19.6 / ouc 2.6.5 before it was
# written; the evidence and the exact JSON schemas are in
# docs/PHASE9_STREAM_AND_THOUGHTS.md. The facts that shape this code:
#
#   * `opencode run --format json` emits ONE complete event per part. A 5 900-char
#     answer arrived as a single `text` event and a 1 164-char thought as a single
#     `reasoning` event — there are no deltas to stitch, so one event is one
#     bubble. The aggregator still keys on `part.id` so a future delta-emitting
#     version coalesces instead of spraying Telegram.
#   * Event type and part type DISAGREE for three of the six events (`tool_use`
#     carries `part.type == "tool"`, `step_start`/`step_finish` carry hyphenated
#     `step-start`/`step-finish`). Both spellings are accepted; keying on only one
#     silently drops events.
#   * `--thinking` is what makes reasoning appear on stdout at all. Without it the
#     same model on the same prompt emits zero `reasoning` events — but still
#     PERSISTS them to SQLite. That makes the store a real fallback rather than a
#     mirror of the stream.
#   * The store is a strict superset of stdout and also holds the operator's own
#     prompt as a `text` part, so channel (b) is filtered to assistant messages
#     created after this turn began.
#
# Unknown event types are IGNORED, never dumped: a catch-all "else: print line" is
# exactly how a secret ends up in a chat that outlives the turn.
EVENT_THOUGHT = "thought"
EVENT_TOOL = "tool_call"
EVENT_MESSAGE = "message"

_THINK_TAG_RE = re.compile(r"<think>.*?</think>", re.S | re.I)
_TG_SEND_RE = re.compile(r"\[TG_SEND:[^\]]+\]")
_EVENT_POST_TIMEOUT = 25      # one Worker round trip
_EVENT_RETRIES = 2            # a retry reuses the same seq, so it cannot reorder
_EVENT_DRAIN_SECS = 120       # how long a turn may wait for its own bubbles
_STORE_REASONING_LIMIT = 200  # hard bound on the channel-(b) top-up query


def _part_is_complete(part):
    """`part.time.end` is opencode's own statement that a part has finished."""
    t = part.get("time") if isinstance(part.get("time"), dict) else {}
    return bool(t.get("end"))


def _store_reasoning_parts(session_id, since_ms, upto_ms=None, db=None):
    """Channel (b): reasoning parts opencode persisted but never printed.

    Consulted ONLY while stdout has yielded no `reasoning` event for this turn
    (an older daemon, or an ouc resume that lost `--thinking`), and only for
    assistant parts created after the turn began. The store also holds the
    operator's own prompt as a `text` part and every older session's reasoning;
    echoing either back would be worse than showing nothing.

    Read-only, indexed on session_id, bounded by LIMIT — this is the node's own
    SQLite, so it costs no D1 quota at all.
    """
    path = db or _SESS_DB
    if not session_id:
        return []
    try:
        if not os.path.exists(path):
            return []
    except Exception:
        return []
    sql = ("SELECT p.id, json_extract(p.data, '$.text') AS txt, p.time_created "
           "FROM part p JOIN message m ON m.id = p.message_id "
           "WHERE p.session_id = ? "
           "AND json_extract(p.data, '$.type') = 'reasoning' "
           "AND p.time_created >= ? ")
    args = [str(session_id), int(since_ms)]
    if upto_ms:
        sql += "AND p.time_created <= ? "
        args.append(int(upto_ms))
    # A message row without a role is treated as assistant: only user rows must be
    # excluded, and excluding an unlabelled row would drop a real thought.
    sql += ("AND COALESCE(json_extract(m.data, '$.role'), 'assistant') = 'assistant' "
            "ORDER BY p.time_created, p.rowid LIMIT ?")
    args.append(_STORE_REASONING_LIMIT)
    try:
        con = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=2.0)
        try:
            return [(str(r[0]), str(r[1] or "")) for r in con.execute(sql, args) if str(r[1] or "").strip()]
        finally:
            con.close()
    except Exception as e:
        print(f"[c2] reasoning store read failed: {e}", flush=True)
        return []


class _EventEmitter:
    """Single-consumer FIFO delivery of event bubbles to the Worker.

    WHY A THREAD: the bubbles must reach Telegram in the order opencode produced
    them, and the parse loop must never block on a network round trip — a reader
    that stalls applies back-pressure to the child's stdout pipe and slows the
    turn it is only trying to observe. So the producer (the reader loop in
    `_run_ouc`) assigns `seq` at parse time and queues the block; exactly one
    consumer drains the queue, awaiting each response before the next send.
    FIFO + one consumer + await = the chat order is the stream order, and a retry
    re-sends the SAME seq before moving on, so it can never reorder a turn.

    Idempotency lives on the Worker: the key is "<cmd_id>:<seq>", stored in a
    UNIQUE bot_outbox.event_key, so a retried POST that already landed is a no-op
    instead of a duplicate bubble.
    """

    def __init__(self, chat_id, cmd_id):
        self.chat_id = str(chat_id or "")
        self.cmd_id = cmd_id
        self.q = queue.Queue()
        self.delivered = {}       # seq -> bool
        self.message_ids = {}     # seq -> Telegram message_id
        self.errors = []
        self._pending = 0
        self._lock = threading.Lock()
        self._idle = threading.Event()
        self._idle.set()
        self._stop = object()
        # `cmd_id` is the ONLY hard requirement: it is what makes the idempotency
        # key. An empty chat_id is normal — C2_CHAT_ID is not set on this node and
        # the Worker falls back to its own ADMIN_CHAT_ID, which is the same chat
        # every other delivery uses. Gating on chat_id (the first cut of this code
        # did) silently disabled the whole stream: the turn classified every event
        # correctly, delivered nothing, and the operator got only the ack's
        # fallback answer.
        self.alive = self.cmd_id is not None
        self.t = None
        if self.alive:
            self.t = threading.Thread(target=self._run, name="p9-events", daemon=True)
            self.t.start()

    # --- producer API ---------------------------------------------------
    def emit(self, seq, kind, text):
        if not self.alive:
            return False
        with self._lock:
            self._pending += 1
            self._idle.clear()
        self.q.put((seq, kind, text))
        return True

    def drain(self, timeout=_EVENT_DRAIN_SECS):
        """Wait for every queued bubble, then stop the consumer.

        This MUST complete before the turn's /ack: an ack that overtakes the last
        bubble would let the Worker send its banner (or clear the working
        indicator) above content that has not been delivered yet.
        """
        if not self.alive:
            return dict(self.delivered)
        self._idle.wait(timeout=max(1, timeout))
        self.q.put(self._stop)
        try:
            self.t.join(timeout=15)
        except Exception:
            pass
        return dict(self.delivered)

    # --- consumer -------------------------------------------------------
    def _run(self):
        while True:
            item = self.q.get()
            try:
                if item is self._stop:
                    return
                seq, kind, text = item
                ok, mid = self._post(seq, kind, text)
                self.delivered[seq] = ok
                if mid:
                    self.message_ids[seq] = mid
            except Exception as e:
                self.errors.append(str(e)[:200])
            finally:
                with self._lock:
                    if self._pending > 0:
                        self._pending -= 1
                    if self._pending == 0:
                        self._idle.set()

    def _post(self, seq, kind, text):
        data = {"chat_id": self.chat_id, "cmd_id": self.cmd_id,
                "seq": int(seq), "kind": kind, "text": text}
        last = ""
        for attempt in range(_EVENT_RETRIES + 1):
            try:
                r = api_request("/events", method="POST", data=data,
                                timeout=_EVENT_POST_TIMEOUT) or {}
                if r.get("ok"):
                    return True, r.get("message_id")
                # A verdict the Worker computed (bad kind, bad seq) is final:
                # retrying cannot make it deliverable.
                last = str(r.get("error") or "rejected")
                break
            except Exception as e:
                last = str(e)[:200]
                if attempt < _EVENT_RETRIES:
                    time.sleep(0.4 * (attempt + 1))
        self.errors.append(f"seq={seq} kind={kind}: {last}")
        print(f"[c2] event undelivered seq={seq} kind={kind}: {last}", flush=True)
        return False, None


class EventStream:
    """Turns one turn's NDJSON into chronological, separate Telegram bubbles.

    Replaces the Phase 7 `_TraceClassifier`, which collapsed every thought, tool
    call and partial answer into ONE edited message. v9.0 sends one standalone
    message per logical block:

        reasoning part -> 💭 <thought text>
        tool part      -> 🔧 <tool name>          (name only — never arguments,
                                                   never stdout, never a path)
        text part      -> <the model's prose>      (verbatim: no prefix, no
                                                   telemetry, no trace chrome)

    `step_start`/`step_finish` are boundaries, never bubbles. `error` events keep
    the Phase 6 rotation path.
    """

    def __init__(self, progress=None, chat_id=None, cmd_id=None, session_id="",
                 store_db=None):
        self.p = progress
        self.chat_id = str(chat_id if chat_id is not None
                           else (getattr(progress, "chat_id", "") or os.environ.get("C2_CHAT_ID") or ""))
        self.cmd_id = cmd_id if cmd_id is not None else getattr(progress, "cmd_id", None)
        self.session_id = str(session_id or "")
        self.store_db = store_db
        self.started_ms = int(time.time() * 1000)
        self.seq = 0                       # strictly monotonic, assigned at parse time
        self.counts = {EVENT_THOUGHT: 0, EVENT_TOOL: 0, EVENT_MESSAGE: 0}
        self.stdout_thoughts = 0           # thoughts that came from the STREAM
        self.store_thoughts = 0            # thoughts topped up from channel (b)
        self.errors = []
        self.message_seqs = []
        self.thought_seqs = []
        self.tool_names = []
        self._open_pid = None
        self._open_kind = None
        self._buf = []
        self._seen_pids = set()         # every part id this turn has shown us
        self._closed = set()            # part ids already emitted as a whole block
        self._seen_calls = set()        # tool callIDs: one bubble per call
        self.emitter = _EventEmitter(self.chat_id, self.cmd_id)
        self.delivery = {}

    # --- block aggregation ---------------------------------------------
    def _next_seq(self):
        self.seq += 1
        return self.seq

    def _emit(self, kind, text, source="stdout"):
        """One logical block -> one bubble. Empty blocks are dropped, but the seq
        is consumed only by blocks that are actually emitted, so the operator's
        chat never contains a bare "💭" with nothing after it."""
        body = (text or "")
        if kind == EVENT_MESSAGE:
            body = self._clean_message(body)
        if not body.strip():
            return None
        seq = self._next_seq()
        self.counts[kind] = self.counts.get(kind, 0) + 1
        if kind == EVENT_MESSAGE:
            self.message_seqs.append(seq)
        elif kind == EVENT_THOUGHT:
            self.thought_seqs.append(seq)
            if source == "store":
                self.store_thoughts += 1
        self.emitter.emit(seq, kind, body)
        if self.p:
            try:
                self.p.event(kind, body)
            except Exception:
                pass
        return seq

    @staticmethod
    def _clean_message(text):
        """The operator gets the model's words and nothing else.

        Two things are stripped here rather than trusted to post-processing:
          * `<think>…
</think>

` blocks that a provider leaked into a text part
            (none were observed on this gateway, but a leaked tag must never reach
            the chat — measured: 0 hits across every probe stream);
          * `[TG_SEND:<path>]` plumbing, which the model is instructed to emit and
            which `_handle_ai_turn` turns into a real attachment. Streaming it
            verbatim would show the operator the directive instead of the file.
        """
        raw = str(text or "")
        t = _THINK_TAG_RE.sub("", raw)
        t = _TG_SEND_RE.sub("", t)
        if t != raw:
            # Something was removed, so also remove the whitespace hole it leaves:
            # a bubble ending in a stray blank line is plumbing showing through.
            # Only then — an untouched part is passed on byte-for-byte, because
            # "100% pure model text" means exactly what the model wrote.
            t = t.strip()
        return t

    def _flush_open(self):
        if self._open_pid is None and not self._buf:
            return
        pid, kind, buf = self._open_pid, self._open_kind, "".join(self._buf)
        self._open_pid, self._open_kind, self._buf = None, None, []
        if pid:
            # Remember that this part is FINISHED. opencode 1.19.6 emits one
            # complete event per part, but a replay (a resumed child re-printing a
            # part, or a future version re-emitting on completion) must not put the
            # same block in the chat twice.
            self._closed.add(pid)
        if kind and buf:
            self._emit(kind, buf)

    def _accumulate(self, pid, kind, text, complete):
        """Append to the open block, flushing first if a DIFFERENT part began.

        With 1.19.6 every part arrives complete, so this emits immediately. If a
        future version streams deltas for one `part.id`, they coalesce here and
        the block is emitted once — at `time.end`, at the next part, at the step
        boundary, or at EOF. One logical block, one bubble, either way.
        """
        if pid and pid in self._closed and self._open_pid != pid:
            return                      # already delivered as a finished block
        if self._open_pid != pid or self._open_kind != kind:
            self._flush_open()          # a different part (or kind) began
            self._open_pid, self._open_kind, self._buf = pid, kind, []
        if pid:
            self._seen_pids.add(pid)
        self._buf.append(text or "")
        if complete or not pid:
            self._flush_open()

    # --- channel (b) top-up --------------------------------------------
    def _drain_store_reasoning(self, upto_ms=None):
        """Emit persisted-but-unprinted thoughts, in order, before anything else.

        Called before a tool/message bubble and at every step boundary, so in the
        degraded mode (stdout printed no reasoning) the operator still sees the
        thought ABOVE the tool call it produced, not in a pile at the end. Once
        stdout has produced a single thought this never runs again: the stream is
        authoritative and reading the store would only risk a duplicate.
        """
        if self.stdout_thoughts or not self.session_id:
            return 0
        n = 0
        for pid, text in _store_reasoning_parts(self.session_id, self.started_ms,
                                                upto_ms, self.store_db):
            if pid in self._seen_pids:
                continue
            self._seen_pids.add(pid)
            if self._emit(EVENT_THOUGHT, text, source="store"):
                n += 1
        return n

    # --- producer entry point ------------------------------------------
    def feed(self, line):
        line = (line or "").strip()
        if not line.startswith("{"):
            return
        try:
            ev = json.loads(line)
        except Exception:
            return
        if not isinstance(ev, dict):
            return
        etype = str(ev.get("type") or "")
        part = ev.get("part") if isinstance(ev.get("part"), dict) else {}
        ptype = str(part.get("type") or "")
        sid = ev.get("sessionID") or part.get("sessionID")
        if sid:
            self.session_id = str(sid)
        pid = part.get("id")

        try:
            # ---- tool call: one bubble per callID, NAME ONLY ----------------
            if ptype == "tool" or etype in ("tool_use", "tool_call", "tool"):
                call = part.get("callID") or pid or etype
                if call in self._seen_calls:
                    return            # pending + completed for the same call
                self._seen_calls.add(call)
                name = (part.get("tool") or part.get("name")
                        or ev.get("tool") or ev.get("name") or "")
                if not name:
                    # `state.title` is a last resort and is sanitised Worker-side
                    # to a bare name, so it can never carry arguments.
                    st = part.get("state") if isinstance(part.get("state"), dict) else {}
                    name = st.get("tool") or ""
                self._flush_open()
                self._drain_store_reasoning()
                seq = self._emit(EVENT_TOOL, str(name or "tool"))
                if seq:
                    self.tool_names.append(re.sub(r"[^A-Za-z0-9_.:/-]", "", str(name))[:48] or "tool")
                return

            # ---- reasoning: the thought -----------------------------------
            if ptype == "reasoning" or etype in ("reasoning", "reasoning_delta", "thinking"):
                self._flush_open()
                self._accumulate(pid, EVENT_THOUGHT, part.get("text"), _part_is_complete(part))
                if part.get("text"):
                    self.stdout_thoughts += 1
                return

            # ---- text: intermediate AND final answer ----------------------
            if ptype == "text" or etype in ("text", "text_delta"):
                self._drain_store_reasoning()
                self._accumulate(pid, EVENT_MESSAGE, part.get("text"), _part_is_complete(part))
                return

            # ---- step boundaries: flush, never a bubble -------------------
            if ptype in ("step-start", "step_start") or etype in ("step_start", "step-start"):
                self._flush_open()
                self._drain_store_reasoning()
                return
            if ptype in ("step-finish", "step_finish") or etype in ("step_finish", "step-finish"):
                self._flush_open()
                self._drain_store_reasoning()
                return

            # ---- typed error: the Phase 6 rotation path, unchanged --------
            if etype in ("error", "step_error"):
                self._flush_open()
                err = ev.get("error") if isinstance(ev.get("error"), dict) else {}
                data = err.get("data") if isinstance(err.get("data"), dict) else {}
                msg = str(err.get("message") or data.get("message") or "")
                self.errors.append(msg[:200] or etype)
                blob = json.dumps(err or ev).lower()
                if any(sig in blob for sig in WALL_SIGNATURES) and self.p:
                    self.p.wall(os.environ.get("OUC_BACKEND", "") or "")
                return

            # Anything else is deliberately dropped: unknown part types carry no
            # operator-visible content, and guessing is how raw payloads leak.
        except Exception as e:
            print(f"[c2] event classify failed: {e}", flush=True)

    # --- end of turn ----------------------------------------------------
    def finish(self):
        """Flush the tail, top up from the store, and WAIT for delivery.

        Returns the summary `_handle_ai_turn` puts in the ack: how many bubbles of
        each kind were emitted, whether the final one was actually delivered (which
        is what tells the Worker not to send the answer a second time), and the
        highest seq used.
        """
        self._flush_open()
        self._drain_store_reasoning()
        self.delivery = self.emitter.drain(_EVENT_DRAIN_SECS)
        last_msg = self.message_seqs[-1] if self.message_seqs else None
        final_delivered = bool(last_msg is not None and self.delivery.get(last_msg))
        return {
            "events_sent": sum(1 for v in self.delivery.values() if v),
            "events_failed": sum(1 for v in self.delivery.values() if not v),
            "seq_max": self.seq,
            "thoughts": self.counts.get(EVENT_THOUGHT, 0),
            "thoughts_from_store": self.store_thoughts,
            "tools": self.counts.get(EVENT_TOOL, 0),
            "tool_names": list(self.tool_names),
            "messages": self.counts.get(EVENT_MESSAGE, 0),
            "answer_streamed": final_delivered,
            "final_seq": last_msg,
            "session_id": self.session_id,
            # Typed `error` events seen on the stream (a provider failure, a quota
            # wall). Reported so a turn that produced no bubbles can be explained
            # instead of looking like a silent success.
            "stream_errors": list(self.errors)[:6],
            "delivery_errors": list(self.emitter.errors)[:6],
        }


def _run_ouc(prompt, session_id="", timeout=None, progress=None, stream=None,
             model=None):
    """One AI turn, executed through `ouc run` -- never opencode directly.

    WHY THIS EXISTS (the Phase 6 correction):
    The daemon used to invoke `opencode run` itself and then try to reproduce the
    wall->rotate->resume behaviour on its own. That bypassed ouc entirely, which
    means ouc's wall detector (failure_from_event / WALL_PATTERNS), its key
    rotation engine (warp-cli rotate-keys -> fresh registration -> Psiphon
    fallback) and its `-c` session continuation all sat idle. Reproducing that
    logic in the daemon was both wrong and worse: it was the reason
    `ouc status` reported `walls seen: 0 / resumes: 0` while turns were failing.

    `ouc run` ALREADY does the whole job in _managed_native_loop():
      * run_child() classifies each invocation from typed NDJSON error events;
      * on cls == 'quota' it calls rotate_until_healthy() (rotate-keys, then a
        fresh registration, then Psiphon after OUC_WARP_FALLBACK_THRESHOLD);
      * it then rebuilds argv via resume_argv(session=<exact session>,
        model=<same model>) and loops -- so the retry is the SAME session on the
        SAME model, and prints "↻ continuing the same session on <block>".

    This function therefore only has to (a) launch it, (b) stream its output so
    milestones can be emitted while it works, and (c) parse the final JSON events.

    The model is locked: `-m <active_model>` is passed explicitly and never
    changed here, and ouc's loop carries the same model into every resume.
    """
    timeout = timeout or float(os.environ.get("C2_AI_TIMEOUT", "300"))
    env = _opencode_env()
    # Clause 1.3: teach the model that it can actually deliver a file.
    #
    # This is appended to opencode's system prompt via the documented
    # OPENCODE_INSTRUCTIONS hook rather than baked into the user's prompt, so it
    # cannot be mistaken for part of their question. Without it the model says
    # "here is the content, save it yourself", which is exactly the gap this
    # clause exists to close.
    env["OPENCODE_INSTRUCTIONS"] = (
        "You run inside a Linux Codespace reachable by the operator through "
        "Telegram. To send a real file (not a code block) into the chat, run: "
        "`tg-send <absolute-path> \"<short caption>\"` in the shell. Use it "
        "whenever the user asks you to send/give/deliver a file, script, "
        "archive, image or report. Create the file first, then tg-send it. A "
        "directory is archived to .tar.gz automatically. Never claim a file was "
        "sent unless the tg-send command printed a JSON object containing "
        '"ok":true.'
    )
    argv, model, thinking_used = _turn_argv(prompt, session_id, model=model)
    started = time.time()
    out_parts = []
    err_parts = []
    wall_seen = False
    rotated = False
    rotated_from = ""
    new_block = ""

    try:
        # start_new_session puts the turn in its own process group. Without it a
        # deadline kill can only signal the direct child, and the grandchildren
        # that still hold the stdout pipe decide when the call actually returns.
        proc = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                text=True, env=env, cwd=get_cwd(), bufsize=1,
                                start_new_session=True)
    except FileNotFoundError:
        return {"answer": "", "session_id": session_id, "thinking_level": "off",
                "wall": False,
                "error": "ouc binary not found", "exit": 127, "secs": 0.0,
                "rotated": False, "rotated_from": "", "new_block": "",
                "model": model}

    # Drain stderr on a thread so a chatty ouc can never fill the pipe and
    # deadlock the turn (the classic Popen-with-two-pipes stall).
    def _drain_err():
        try:
            for line in proc.stderr:
                err_parts.append(line)
        except Exception:
            pass

    t_err = threading.Thread(target=_drain_err, daemon=True)
    t_err.start()

    # C2_AI_TIMEOUT has to be enforced on the CLOCK, not on the output stream.
    #
    # The check inside the read loop below only runs when a line ARRIVES, so a
    # turn that goes silent never re-enters it: `for line in proc.stdout` simply
    # blocks. Observed live during the Phase 8 acceptance run -- opencode had
    # already created the file and delivered it with tg-send (both assertions
    # passed) and then hung without emitting another event. The turn was still
    # running 12 minutes later against a 300s timeout, and because this daemon
    # is single-threaded every command queued behind it: inbound file uploads,
    # shell jobs and button taps all went unanswered. One hung turn made the bot
    # deaf, with nothing in the logs to say why.
    timed_out = {"hit": False}

    def _kill_tree():
        # Kill the PROCESS GROUP, not just the direct child.
        #
        # `ouc run` spawns `opencode run`, which in turn spawns whatever shell
        # the model asks for. proc.kill() signals only the immediate child; the
        # grandchildren survive and keep the stdout pipe open, so
        # `for line in proc.stdout` blocks until THEY finish. Proved with a
        # silent stand-in child: the watchdog fired and the direct child died at
        # the deadline (exit -9), yet the call still took 98s against a 10s
        # timeout because a 90s `sleep` below it held the pipe. Closing the pipe
        # here instead would raise inside the reader loop, so the group kill is
        # the honest fix: every writer dies, EOF arrives, the loop exits.
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass

    def _deadline_watchdog():
        end = started + timeout
        while time.time() < end:
            if proc.poll() is not None:
                return
            time.sleep(0.5)
        if proc.poll() is None:
            timed_out["hit"] = True
            _kill_tree()

    t_wd = threading.Thread(target=_deadline_watchdog, daemon=True)
    t_wd.start()

    # Phase 9: the stream owns this turn's chronology. It must see the FIRST line
    # ouc prints, and it is created per TURN rather than per invocation — a
    # quota-wall retry spawns a second `ouc run`, and a fresh stream would restart
    # `seq` at 1 and collide with the idempotency keys the first leg already used,
    # which would silently swallow the second leg's bubbles.
    owns_stream = stream is None
    if owns_stream:
        stream = EventStream(progress=progress, session_id=session_id)

    try:
        for line in proc.stdout:
            out_parts.append(line)
            # v9.0: every NDJSON event is classified as it arrives and handed to
            # the emitter thread, so the operator watches the turn happen as one
            # standalone bubble per logical block instead of staring at a frozen
            # placeholder. Pure observer: it never alters the stream and never
            # reorders events.
            stream.feed(line)
            low = line.lower()
            if any(m in low for m in OUC_WALL_MARKERS):
                if any(m in low for m in OUC_ROTATE_MARKERS):
                    rotated = True
                if not wall_seen:
                    wall_seen = True
                    # Emit IMMEDIATELY: a rotation takes ~90s and silence here is
                    # exactly the dead-bot feeling Phase 6 exists to remove.
                    if progress:
                        try:
                            progress.wall(os.environ.get("OUC_BACKEND", "") or "")
                        except Exception:
                            pass
                # ouc names the new block on the resume line: capture it for the header.
                if "continuing the same session on" in low:
                    try:
                        new_block = line.split("continuing the same session on", 1)[1]
                        new_block = new_block.split("(")[0].strip()
                    except Exception:
                        pass
            if (time.time() - started) > timeout:
                timed_out["hit"] = True
                _kill_tree()
                break
    finally:
        try:
            proc.wait(timeout=30)
        except Exception:
            _kill_tree()
        t_err.join(timeout=5)
        t_wd.join(timeout=5)

    out = "".join(out_parts)
    errc = "".join(err_parts)
    rc = proc.returncode if proc.returncode is not None else 124

    answer, sid, wall_from_events, etxt = _parse_oc_events(out)
    # ouc reports its own verdict on stderr as well as the events; trust either.
    low_err = errc.lower()
    if any(sig in low_err for sig in WALL_SIGNATURES) or wall_seen:
        wall_from_events = True

    # Say so explicitly when the watchdog fired: "empty answer" and "the model
    # was killed at the deadline" need different follow-up, and the operator
    # should not have to guess which one happened.
    err_txt = etxt or (errc.strip()[:400] if rc != 0 else "")
    if timed_out["hit"]:
        err_txt = (f"turn exceeded C2_AI_TIMEOUT ({timeout:.0f}s) with no output "
                   f"and was killed by the watchdog" + (f"; {err_txt}" if err_txt else ""))

    # Only the owner of the stream may finish it: finish() flushes the tail and
    # then BLOCKS until every queued bubble has been delivered, which is what
    # keeps the ack from overtaking the last event. A shared stream (the retry
    # case) is finished once, by _handle_ai_turn, after both legs.
    events = stream.finish() if owns_stream else None

    return {"answer": answer, "session_id": sid or session_id,
            "wall": wall_from_events, "error": err_txt,
            "exit": rc, "secs": time.time() - started,
            "rotated": rotated, "rotated_from": "", "new_block": new_block,
            "model": model, "events": events, "stream": stream,
            "thinking_level": thinking_used}


# Backwards-compatible name. Everything now goes through ouc, so there is exactly
# one execution path and no chance of a caller quietly using the old one.
def _run_opencode(prompt, session_id="", timeout=None, progress=None):
    return _run_ouc(prompt, session_id, timeout, progress)


def _ai_rotate():
    """Ask ouc to rotate egress. Returns (ok, secs). Uses hop --wait."""
    started = time.time()
    try:
        r = subprocess.run(["ouc", "hop", "--wait", "90"], capture_output=True,
                           text=True, timeout=150)
        return (r.returncode == 0), time.time() - started
    except Exception:
        return False, time.time() - started


def _ouc_state_path():
    return "/opt/opencode-unlimited/ouc.env"


def _set_ouc_env(key, value):
    """Merge KEY=value into ouc's own env file, preserving everything else.

    ouc reads this file on start; rewriting the whole file is what makes the
    choice survive the next supervisor restart.
    """
    path = _ouc_state_path()
    lines, seen = [], False
    try:
        with open(path, "r", encoding="utf-8") as f:
            for line in f.read().splitlines():
                if line.strip().startswith(key + "="):
                    lines.append(f"{key}={value}")
                    seen = True
                elif line.strip():
                    lines.append(line)
    except Exception:
        pass
    if not seen:
        lines.append(f"{key}={value}")
    try:
        with open(path, "w", encoding="utf-8") as f:
            f.write("\n".join(lines) + "\n")
        return True
    except Exception:
        return False


def _net_report(res):
    if not res.get("ok"):
        return ("⚠️ <b>Network switch failed</b>\n"
                f"<code>{(res.get('error') or res.get('detail') or '')[:400]}</code>")
    tag = res.get("mode") or res.get("region") or ""
    old, new = res.get("old_ip") or "—", res.get("new_ip") or "—"
    kind = "IPv4 /32" if str(res.get("backend", "")).lower() == "psiphon" else "IPv6 /64"
    # A region change is a distinct action from a mode change and used to be
    # reported as if it were a mode switch, which made "Engine: PSIPHON · DE"
    # easy to misread.
    head = "Region applied" if res.get("region") else "Network switched"
    return (f"🌐 <b>{head}</b>\n"
            f"Engine: <b>{str(res.get('backend','')).upper() or '?'}</b> · {tag}\n"
            f"<code>{old}</code> → <code>{new}</code> ({kind})")


def _push_telemetry(key="ouc"):
    """Tell the Worker what the box's egress really is right now.

    A net switch does not run an AI turn, and the Worker only refreshed the 'ouc'
    telemetry row on /ack during an AI turn. Without this the Network card kept
    reporting the engine and IP from before the switch, which is worse than
    showing nothing: it is confidently wrong. Best-effort -- a failed push must
    never break the switch that already succeeded.
    """
    try:
        summ = _ouc_summary()
        api_request("/telemetry", method="POST", data={
            "key": key,
            "egress_ip": summ.get("egress_ip") or "",
            "backend": summ.get("backend") or "",
            "blacklisted": int(summ.get("blacklisted") or 0),
            "session_id": summ.get("session_id") or "",
            "wall_count": 0,
        })
    except Exception as e:
        print(f"telemetry push failed: {e}", flush=True)


def _persist_ouc_mode(env_updates, wait_backend="", timeout=120):
    """Write mode settings and make the RUNNING supervisor actually adopt them.

    Phase 7.1 defect: `_set_ouc_env()` wrote /opt/opencode-unlimited/ouc.env,
    but ouc never read that file -- so `net:mode:psiphon` looked like it worked
    (the immediate `ouc hop --backend psiphon` does use the flag) while the
    background supervisor kept its startup `backend_mode` and reverted to WARP
    on the next rotation. Independent of that, a daemon that is already running
    holds the old value in memory: nothing short of a restart changes it.

    So persistence is two steps: (1) write the file, which the patched
    `load_ouc_env_file()` now reads at every startup, and (2) restart the
    supervisor inside the environment that carries the same values, so the very
    next rotation -- and every one after a restart -- honours the operator's
    choice.

    `wait_backend` polls `ouc status --json` until it reports the requested
    backend with a live egress, because "the file was written" is not the same
    claim as "the tunnel is now on Psiphon".
    """
    for key, value in env_updates.items():
        _set_ouc_env(key, str(value))

    env = dict(os.environ)
    env.update({k: str(v) for k, v in env_updates.items()})

    detail = []
    try:
        subprocess.run(["ouc", "stop"], capture_output=True, text=True, timeout=90)
        detail.append("supervisor stopped")
    except Exception as e:
        detail.append(f"stop: {e}")
    try:
        subprocess.run(["ouc", "start"], capture_output=True, text=True,
                       timeout=180, env=env)
        detail.append("supervisor started")
    except Exception as e:
        detail.append(f"start: {e}")

    # Confirmation, not assumption. Two separate facts have to hold:
    #   * the CONFIGURED backend is what the operator asked for (this is what
    #     "the setting persisted" means), and
    #   * an egress exists, so the tunnel is actually usable.
    # The configured value is read straight from `ouc status --json` ->
    # backends.mode, because `active` only changes on the next rotation and would
    # make a perfectly-good mode switch look like a failure until one happened.
    confirmed = ""
    active = ""
    deadline = time.time() + timeout
    while time.time() < deadline:
        summ = _ouc_summary(force=True)
        configured = str((summ.get("backends") or {}).get("mode") or "").lower()
        active = str((summ.get("backends") or {}).get("active") or "").lower()
        backend = str(summ.get("backend") or "").lower()
        have_egress = bool(summ.get("egress_ip"))
        if wait_backend:
            # warp/psiphon: the CONFIGURED mode must match and the tunnel must
            # be carrying traffic. `active` is deliberately NOT required here:
            # a restart alone never moves traffic onto a new backend, so waiting
            # for it would burn the whole timeout every time -- the caller hops
            # immediately afterwards, and that is what makes it active. (This
            # was measured: a live `net:mode:psiphon` sat out the full 120 s and
            # reported active=warp.) The post-hop assertion covers `active`.
            if configured == wait_backend.lower() and have_egress:
                confirmed = configured
                break
        else:
            # auto: there is no fixed target; report whichever is live.
            if have_egress:
                confirmed = configured or backend
                break
        time.sleep(3)
    detail.append(f"configured={confirmed or 'none'} active={active or '?'}")
    return {"ok": bool(confirmed), "backend": confirmed or active,
            "active": active, "detail": "; ".join(detail)}


def _net_switch(mode):
    """Switch the egress engine. mode in {warp, psiphon, auto}."""
    mode = (mode or "").lower()
    if mode not in ("warp", "psiphon", "auto"):
        return {"ok": False, "error": f"unknown mode {mode!r}"}

    before = _ouc_summary()
    # Persist first (file + supervisor restart), then hop so the change is
    # visible immediately as well as durable. A mode that only survives until
    # the next rotation is the defect this replaces.
    persisted = _persist_ouc_mode(
        {"OUC_BACKEND_MODE": mode},
        wait_backend="" if mode == "auto" else mode)
    argv = ["ouc", "hop", "--wait", "90"] if mode == "auto" else \
           ["ouc", "hop", "--backend", mode, "--wait", "90"]
    try:
        r = subprocess.run(argv, capture_output=True, text=True, timeout=300)
        out = ((r.stdout or "") + (r.stderr or "")).strip()
    except Exception as e:
        out = f"hop failed: {e}"
    after = _ouc_summary()
    _push_telemetry()
    return {
        "ok": bool(after.get("egress_ip")),
        "mode": mode,
        "old_ip": before.get("egress_ip") or "",
        "new_ip": after.get("egress_ip") or "",
        "backend": after.get("backend") or "",
        "persisted": persisted,
        # The backend actually carrying traffic AFTER the hop. `persisted`
        # proves the setting is durable; this proves it is engaged right now.
        "active": (after.get("backends") or {}).get("active") or "",
        "detail": out[-600:],
    }


def _net_region(cc):
    """Put <cc> at the front of OUC_PSIPHON_REGIONS and hop to that country."""
    cc = (cc or "").upper()
    if not cc.isalpha() or len(cc) != 2:
        return {"ok": False, "error": f"bad region {cc!r}"}
    before = _ouc_summary()
    persisted = _persist_ouc_mode(
        {"OUC_PSIPHON_REGIONS": cc, "OUC_BACKEND_MODE": "psiphon"},
        wait_backend="psiphon")
    try:
        r = subprocess.run(["ouc", "hop", "--backend", "psiphon", "--wait", "90"],
                           capture_output=True, text=True, timeout=300)
        out = ((r.stdout or "") + (r.stderr or "")).strip()
    except Exception as e:
        out = f"hop failed: {e}"
    after = _ouc_summary()
    _push_telemetry()
    return {
        "ok": bool(after.get("egress_ip")),
        "region": cc,
        "old_ip": before.get("egress_ip") or "",
        "new_ip": after.get("egress_ip") or "",
        "backend": after.get("backend") or "",
        "persisted": persisted,
        "active": (after.get("backends") or {}).get("active") or "",
        "detail": out[-600:],
    }


def _net_doctor():
    """Health probe: does the bridge actually carry traffic right now?"""
    st = _ouc_status() or {}
    proxy = st.get("proxy") or {}
    egress = st.get("egress") or ""
    reachable = False
    try:
        r = subprocess.run(
            ["curl", "-s", "--max-time", "20", "-x", OUC_BRIDGE, "https://api64.ipify.org"],
            capture_output=True, text=True, timeout=40)
        reachable = bool((r.stdout or "").strip())
    except Exception:
        pass
    return {
        "bridge_open": bool(proxy.get("bridge_open")),
        "socks_open": bool(proxy.get("socks_open")),
        "egress": egress,
        "backend": ((st.get("backends") or {}).get("active") or ""),
        "reachable": reachable,
        "warp": (st.get("warp") or {}).get("status") or "",
    }


# ---------------- keep-alive Layer 1 (in-container heartbeat) -------------
KEEPALIVE_PIDFILE = "/tmp/bridge/keepalive.pid"
KEEPALIVE_INTERVAL = 600          # 10 minutes, per the brief


def _keepalive_tick():
    """Exercise the activity surfaces GitHub looks at, then tell the Worker."""
    notes = []
    # 1. A real sshd handshake on :2222 produces utmp/wtmp + auth log entries.
    try:
        r = subprocess.run(
            ["ssh", "-p", "2222", "-o", "StrictHostKeyChecking=no",
             "-o", "BatchMode=yes", "-o", "ConnectTimeout=8",
             "root@127.0.0.1", "true"],
            capture_output=True, timeout=20)
        notes.append("ssh_loopback=" + ("ok" if r.returncode == 0 else str(r.returncode)))
    except Exception as e:
        notes.append("ssh_loopback=err")
    # 2. Keep a pts alive so the container has a login record.
    try:
        with open("/dev/pts/ptmx", "rb+") as f:
            f.write(b"\n")
            f.flush()
        notes.append("pts=ok")
    except Exception:
        notes.append("pts=na")
    # 3. Tell the Worker, so Layer 2 can see the container is still alive.
    try:
        api_request("/keepalive", method="POST",
                    data={"ts": int(time.time()), "notes": " ".join(notes)})
        notes.append("worker=ok")
    except Exception:
        notes.append("worker=fail")
    return " ".join(notes)


def _keepalive_start(hours):
    """Spawn the heartbeat thread; idempotent."""
    import threading
    global _KEEPALIVE_THREAD
    if _KEEPALIVE_THREAD and _KEEPALIVE_THREAD.is_alive():
        return False
    deadline = time.time() + float(hours or 0) * 3600

    def _loop():
        while time.time() < deadline:
            try:
                print(f"[keepalive] {_keepalive_tick()}", flush=True)
            except Exception as e:
                print(f"[keepalive] tick error: {e}", flush=True)
            for _ in range(KEEPALIVE_INTERVAL):
                if time.time() >= deadline:
                    return
                time.sleep(1)

    _KEEPALIVE_THREAD = threading.Thread(target=_loop, daemon=True,
                                         name="keepalive-heartbeat")
    _KEEPALIVE_THREAD.start()
    return True


def _keepalive_stop():
    global _KEEPALIVE_THREAD
    _KEEPALIVE_THREAD = None    # the loop exits on its own deadline; daemon flag
    return True


_KEEPALIVE_THREAD = None



# =============================================================================
# PART 1 — SINGLE-ANCHOR MILESTONE PROGRESS
# =============================================================================
# One Telegram message per AI turn. Edits go through the Worker's /progress route,
# which talks to Telegram directly and writes NOTHING to D1 -- so progress costs no
# rows_written. Milestone history rides back on the single final ack.
# Clause 1: at most ONE editMessageText per 4-5s. Values below 4s trip
# Telegram's per-chat edit flood control (measured 429 "Too Many Requests" in
# Phase 5 at 2s spacing), which would cost us the trace exactly when it matters.
# v9.0 has no edited trace message, so nothing is throttled any more: one logical
# block is one standalone bubble and the operator sees all of them. These stay
# because (a) PROGRESS_MIN_GAP still de-duplicates an identical URGENT notice
# repeated inside one second, and (b) the acceptance suites read them to prove the
# old trace path is gone rather than merely quiet.
PROGRESS_MIN_GAP = 4.5      # de-dup window for repeated urgent notices
PROGRESS_MAX_EDITS = 12     # retired (no edited trace in v9.0)
PROGRESS_TRACE_MAX_LINES = 12   # retired (no edited trace in v9.0)
PROGRESS_FAST_PATH = 8.0    # under this, zero intermediate edits


class TurnProgress:
    """Owns one turn's operator-visible state.

    PHASE 9 CHANGE. This class used to own a single EDITED message ("Message 2"):
    every thought, tool call and partial answer was appended to one bubble and
    re-sent with editMessageText, throttled by PROGRESS_MIN_GAP. v9.0 replaces
    that with `EventStream`, which sends one STANDALONE message per logical block
    in strict chronological order. What is left here is deliberately small:

      * `cmd_id`        — the identity the event stream needs for its
                         "<cmd_id>:<seq>" idempotency keys, and the command an
                         urgent notice must not close.
      * `event()`       — the record of what was emitted (counts + history for the
                         ack). It never touches Telegram.
      * `wall()` /`model_fallback()` — the Phase 6 guarantees. A rotation takes
                         ~90s and silence during it is the dead-bot feeling this
                         whole design exists to remove, so these still post a real
                         message — as their OWN bubble, never merged into a
                         thought, a tool call or the answer.
      * `open()`        — kept as a no-op because the Worker now sends
                         "⏳ Agent is working..." the instant it queues the prompt,
                         before this node is even awake. A daemon-created anchor
                         would be a second placeholder competing with it.

    The anchor/trace attributes are still reported in the ack (`had_trace`,
    `trace_lines`) so a Worker or a suite reading them sees the truth about v9.0
    rather than a stale Phase 7 shape.
    """

    def __init__(self, chat_id, label="🧠 <b>AI Agent working…</b>", cmd_id=None):
        self.chat_id = chat_id
        self.base = label
        self.cmd_id = cmd_id
        self.message_id = None      # v9.0: there is no single edited trace message
        self.anchor_id = None       # v9.0: the Worker owns the working indicator
        self.edits = 0              # kept for the ack; always 0 in v9.0
        self.last_edit = 0.0
        self.started = time.time()
        self.events = []            # milestone/event history for the final ack
        self.rotated = False
        self.fallback = False
        self.trace_lines = []       # one entry per emitted bubble (diagnostics only)
        self.had_trace = False      # True once any bubble has been emitted
        self.trace_dirty = False
        self.greeted = False
        self.counts = {}
        self._last_thought = ""
        self._last_urgent = {}

    def open(self):
        """No-op in v9.0 — see the class docstring.

        The Worker sends `⏳ Agent is working...` when it queues the prompt and
        stores its message_id on the command row; the first event bubble deletes
        it. A daemon-side anchor would be a SECOND placeholder in the chat, and
        nothing would ever remove it.
        """
        self.last_edit = time.time()
        return True

    # --- v9.0: the record of what the stream emitted ------------------------
    def event(self, kind, text=""):
        """Called by EventStream for every bubble it hands to the emitter.

        Pure bookkeeping: counts, a bounded history for the ack, and nothing else.
        Delivery, ordering and idempotency all belong to the stream and the Worker
        — this method must never touch Telegram, or a bubble would exist twice.
        """
        n = self._bump(kind)
        self.had_trace = True
        body = (text or "").strip()
        if kind == "thought":
            self._last_thought = body
        self.trace_lines.append(f"{kind}#{n}")
        self.events.append({"t": int(time.time() - self.started),
                            "event": kind, "label": body[:80], "seq": n})
        return True

    # --- Phase 7 recorders, kept as thin aliases ----------------------------
    def thought(self, text=""):
        return self.event("thought", text)

    def intermediate(self, text=""):
        return self.event("message", text)

    def tool(self, name):
        """Tool NAMES ONLY — never arguments, never raw stdout.

        The contract forbids raw tool arguments and raw file blobs in the chat:
        they leak prompts, paths and secrets into a message that outlives the turn.
        """
        safe = re.sub(r"[^A-Za-z0-9_.:/-]", "", str(name or "tool"))[:48] or "tool"
        return self.event("tool_call", safe)

    def _bump(self, key):
        self.counts[key] = self.counts.get(key, 0) + 1
        return self.counts[key]

    # --- urgent, standalone notices ----------------------------------------
    def milestone(self, label, event="milestone", urgent=False):
        """Record a milestone; post it ONLY when it is urgent.

        In v9.0 the ordinary progress pings this used to send are redundant — the
        operator is already watching real bubbles arrive — so a non-urgent
        milestone is recorded in the ack history and NOT sent. An urgent one (a
        quota wall, a rotation, a model fallback) is still delivered immediately,
        as its OWN message, because those are exactly the moments when the turn
        goes quiet for ~90s and silence reads as a dead bot.

        It is posted through /ack with status="running" so the command is never
        closed by a progress notice, and with kind="html" so the markup survives
        (kind="notice" escapes it).
        """
        elapsed = int(time.time() - self.started)
        self.events.append({"t": elapsed, "event": event, "label": label})
        if not urgent:
            return False
        # Collapse an identical notice repeated inside PROGRESS_MIN_GAP: ouc can
        # report the same wall twice in a second, and two identical urgent bubbles
        # would be noise rather than information.
        last = self._last_urgent.get(label)
        if last and (time.time() - last) < PROGRESS_MIN_GAP:
            return False
        self._last_urgent[label] = time.time()
        if self.cmd_id is None:
            return False
        try:
            ack_notice(self.cmd_id, label, status="running", kind="html")
            self.edits += 1
            return True
        except Exception as e:
            print(f"[c2] urgent milestone failed: {e}", flush=True)
            return False

    # --- states the spec calls out -------------------------------------------
    def thinking(self, secs):
        # Superseded: the operator now sees the actual 💭 bubble.
        return self.milestone("💭 thinking", "milestone") if secs > PROGRESS_FAST_PATH else False

    def tools(self):
        # Superseded: the operator now sees the actual 🔧 bubble.
        return self.milestone("🔧 running tools")

    def wall(self, backend):
        self.rotated = True
        return self.milestone(
            f"🔄 <b>Quota wall hit!</b> Rotating egress IP via <b>{(backend or 'WARP/Psiphon').upper()}</b> &amp; resuming session…",
            "rotation", urgent=True)

    def model_fallback(self, requested, actual):
        self.fallback = True
        return self.milestone(
            f"⚠️ Model fallback <code>{requested}</code> → <b>{actual}</b>",
            "fallback", urgent=True)


# =============================================================================
# PHASE 11 CLAUSES 1 & 2: the Swarm orchestrator
# =============================================================================
# The engine lives in swarm_engine.py and runs as a CHILD PROCESS. Its own header
# explains why (the daemon is a single-threaded supervisor that must keep
# answering /cancel and /kill while a mission runs for tens of minutes); what
# matters here is the contract this code implements:
#
#   IN   argv                     -> see _swarm_argv()
#   OUT  stdout, NDJSON in order  -> {"t":"bubble",...} one Telegram bubble each
#                                    {"t":"log",...}    counted, never a bubble
#                                    {"t":"result",...} exactly once, LAST
#   ERR  stderr                   -> a hard crash only
#
# Every bubble goes through THIS turn's EventStream, so each one gets its own
# monotonic seq and its own Telegram message. Clause 2's "never mix 🧭 🔨 🧪 💭 🔧
# in one bubble" is therefore a structural property — one NDJSON line, one
# _emit(), one send — and not something a later formatter has to remember.
SWARM_BIN = os.environ.get("C2_SWARM_BIN", "/usr/local/bin/swarm")
SWARM_DEADLINE = int(os.environ.get("C2_SWARM_DEADLINE", "2400"))
# The engine enforces its own deadline and STILL has to write its ledger and its
# report afterwards, so the daemon's watchdog has to sit outside that window.
# Killing the engine at exactly its own deadline would destroy the very record
# that explains why the run stopped.
SWARM_MARGIN_SECS = float(os.environ.get("C2_SWARM_MARGIN", "180"))
SWARM_REPORT_REL = ".swarm/REPORT.md"
SWARM_LEDGER_REL = ".swarm/last_run.json"
SWARM_REPORT_MAX_CHARS = 3500
SWARM_ERR_DIR = os.environ.get("TMPDIR", "/tmp")


def _swarm_argv(mission, workdir, model="", thinking="", pinned="", deadline=None,
                run_id="", max_retries=None, verify_timeout=None, critic=None,
                send_deliverables=None, binary=None):
    """The exact argv for one swarm run.

    Pure and side-effect free on purpose. A contract buried inside a function that
    spawns a subprocess cannot be mutation-tested — the harness would have to run
    the subprocess to see the argv — which is why _turn_argv(), _compose_prompt()
    and the engine's own OucRunner.argv() are pure functions too.
    """
    argv = [str(binary or SWARM_BIN), "run",
            "--workdir", str(workdir),
            "--mission", str(mission),
            "--deadline", str(int(deadline or SWARM_DEADLINE))]
    if run_id:
        argv += ["--run-id", str(run_id)]
    # The model and the thinking level are passed EXPLICITLY and are never
    # re-derived by the engine: Strict Model Lock means a mission the operator
    # started on a free model does not silently move to a paid one, and the engine
    # hands the same pair to every stage.
    if model:
        argv += ["--model", str(model)]
    if thinking:
        argv += ["--thinking", str(thinking)]
    if pinned:
        argv += ["--pinned", str(pinned)]
    if max_retries:
        argv += ["--max-retries", str(int(max_retries))]
    if verify_timeout:
        argv += ["--verify-timeout", str(int(verify_timeout))]
    if critic in ("on", "off"):
        argv += ["--critic", str(critic)]
    if send_deliverables in ("yes", "no"):
        argv += ["--send-deliverables", str(send_deliverables)]
    return argv


def _swarm_status(result, workdir="", updated_at=None):
    """The exact object stored in ui_state.last_swarm_status.

    Clause 3: the Worker renders swarm status while the node is Shutdown, so this
    must be self-contained — not one field the card has to fetch from a box that is
    switched off.
    """
    r = result if isinstance(result, dict) else {}
    try:
        total = int(r.get("tasks_total") or 0)
    except (TypeError, ValueError):
        total = 0
    try:
        passed = int(r.get("tasks_passed") or 0)
    except (TypeError, ValueError):
        passed = 0
    return {
        "run_id": str(r.get("run_id") or ""),
        "status": str(r.get("status") or "failed"),
        "goal": str(r.get("goal") or "")[:200],
        "tasks_total": total,
        "tasks_passed": passed,
        "workdir": str(r.get("workdir") or workdir or ""),
        "updated_at": int(updated_at if updated_at is not None else time.time()),
    }


def _kill_proc_group(proc):
    """Kill a child's whole process GROUP, and confirm it is gone.

    Shared by the preview tunnels and the swarm engine because it is one rule, and
    two copies of one rule is where a fix gets applied to one and forgotten in the
    other.

    start_new_session=True makes the child a group leader. Signalling only the
    leader leaves its children running: a tunnel's children keep holding the port
    while the card claims it is stopped, and a swarm's children (`ouc` -> opencode
    -> whatever shell a Builder asked for) keep holding the model slot AND the
    stdout pipe, so the reader loop blocks until they finish — the failure
    _run_ouc's _kill_tree() documents at length.

    `os.killpg(pgid, 0)` is NOT a "the group is empty" probe: it succeeds while the
    process exists in any state. So this signals the group and then polls the
    leader, which is the only honest answer available.
    """
    if proc is None:
        return True
    if proc.poll() is not None:
        return True
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(os.getpgid(proc.pid), sig)
        except Exception:
            try:
                proc.send_signal(sig)
            except Exception:
                pass
        for _ in range(40):
            if proc.poll() is not None:
                return True
            time.sleep(0.25)
    return proc.poll() is not None


def _handle_swarm_run(mission, cmd_id=None, progress=None, workdir=None, model=None,
                      thinking=None, pinned=None, deadline=None, run_id=None,
                      critic=None, send_deliverables=None, max_retries=None,
                      verify_timeout=None, keep_lease=True, binary=None):
    """Run one mission, streaming it as chronological bubbles. Returns the dict
    _ack_swarm() turns into this command's single ack.

    `binary` is the one injectable edge, and it exists so the offline harness can
    point this function at a stand-in that speaks the same protocol: everything
    else under test — argv, the pipes, the process group, the reader loop, the
    watchdog, the lease — stays the production code path.
    """
    started = time.time()
    cs = _client_state()
    cwd = str(workdir or get_cwd())
    # The operator's model, thinking level and pinned instructions are read ONCE,
    # here, and passed down explicitly: a mission must not change model halfway
    # because the catalog was refreshed while it ran.
    model = str(model if model is not None else (cs.get("active_model") or ""))
    thinking = str(thinking if thinking is not None else (cs.get("thinking_level") or ""))
    pinned = str(pinned if pinned is not None else (cs.get("pinned_instructions") or ""))
    deadline = int(deadline or SWARM_DEADLINE)
    run_id = str(run_id or ("swarm-%d-%d" % (int(started), os.getpid())))

    out = {"ok": False, "run_id": run_id, "status": "failed", "goal": "",
           "tasks_total": 0, "tasks_passed": 0, "workdir": cwd, "exit_code": None,
           "reason": "", "summary": "", "bubbles": 0, "logs": 0, "bad_lines": 0,
           "events_sent": 0, "seq_max": 0, "degraded": False, "model": model,
           "thinking": thinking, "final_verify_pass": False, "deliverables": [],
           "sent": [], "lease": {}, "lease_lost": False, "timed_out": False,
           "stderr": "", "secs": 0.0, "result": None}

    if not str(mission or "").strip():
        out["reason"] = "the mission is empty"
        return out
    if not os.path.isdir(cwd):
        out["reason"] = "the active project directory does not exist: %s" % cwd
        return out

    stream = EventStream(progress=progress, cmd_id=cmd_id)
    argv = _swarm_argv(mission, cwd, model=model, thinking=thinking, pinned=pinned,
                       deadline=deadline, run_id=run_id, critic=critic,
                       send_deliverables=send_deliverables, binary=binary,
                       max_retries=max_retries, verify_timeout=verify_timeout)

    # A claim the server has reclaimed is a cancellation, not a hiccup: finishing
    # the mission would produce work nobody can be told about, because /ack is a
    # compare-and-swap on a row that is no longer 'claimed'.
    proc_box = {"p": None}
    keeper = LeaseKeeper(cmd_id if keep_lease else 0,
                         on_lost=lambda: _kill_proc_group(proc_box.get("p")))
    err_path = os.path.join(SWARM_ERR_DIR, "c2_swarm_%s.err" % run_id)
    try:
        errf = open(err_path, "wb")
    except Exception:
        errf = subprocess.DEVNULL
        err_path = ""

    try:
        proc = subprocess.Popen(argv, cwd=cwd, stdout=subprocess.PIPE, stderr=errf,
                                stdin=subprocess.DEVNULL, start_new_session=True,
                                text=True, encoding="utf-8", errors="replace")
    except Exception as e:
        out["reason"] = "the swarm engine could not be started: %s" % (str(e)[:200])
        stream._emit(EVENT_MESSAGE,
                     "❌ Swarm could not start: %s" % out["reason"], source="swarm")
        try:
            fin = stream.finish()
            out.update({"events_sent": fin.get("events_sent", 0),
                        "seq_max": fin.get("seq_max", 0)})
        except Exception:
            pass
        if err_path:
            try:
                errf.close()
                os.remove(err_path)
            except Exception:
                pass
        out["secs"] = time.time() - started
        return out

    proc_box["p"] = proc
    timeout_hit = {"hit": False}

    def _watchdog():
        end = started + deadline + SWARM_MARGIN_SECS
        while time.time() < end:
            if proc.poll() is not None:
                return
            time.sleep(0.5)
        if proc.poll() is None:
            timeout_hit["hit"] = True
            _kill_proc_group(proc)

    keeper.start()
    t_wd = threading.Thread(target=_watchdog, daemon=True)
    t_wd.start()
    rc = None
    try:
        for line in proc.stdout:
            line = str(line or "").strip()
            if not line:
                continue
            try:
                ev = json.loads(line)
            except Exception:
                out["bad_lines"] += 1
                continue
            if not isinstance(ev, dict):
                out["bad_lines"] += 1
                continue
            kind = str(ev.get("t") or "")
            if kind == "bubble":
                bk = str(ev.get("kind") or "message")
                ek = EVENT_THOUGHT if bk == "thought" else EVENT_MESSAGE
                if stream._emit(ek, str(ev.get("text") or ""), source="swarm"):
                    out["bubbles"] += 1
            elif kind == "log":
                # Diagnostics are counted, never bubbled: the operator asked for a
                # mission, not the engine's debug stream, and every bubble costs a
                # Telegram send.
                out["logs"] += 1
            elif kind == "result":
                out["result"] = ev
        rc = proc.wait()
    except Exception as e:
        out["reason"] = "reading the swarm's output failed: %s" % (str(e)[:200])
        _kill_proc_group(proc)
        rc = proc.poll()
    finally:
        out["lease"] = keeper.stop()
        out["lease_lost"] = bool(keeper.aborted)
        try:
            if errf not in (None, subprocess.DEVNULL):
                errf.close()
        except Exception:
            pass

    out["exit_code"] = rc
    out["secs"] = time.time() - started
    if err_path:
        try:
            with open(err_path, "r", encoding="utf-8", errors="replace") as f:
                out["stderr"] = f.read(4000)
            os.remove(err_path)
        except Exception:
            pass

    res = out["result"] if isinstance(out["result"], dict) else {}
    for k in ("status", "goal", "reason", "model", "thinking", "workdir"):
        if res.get(k) is not None and str(res.get(k)) != "":
            out[k] = res[k] if k == "goal" else str(res[k])
    for k in ("tasks_total", "tasks_passed"):
        try:
            out[k] = int(res.get(k) or 0)
        except (TypeError, ValueError):
            out[k] = 0
    out["degraded"] = bool(res.get("degraded"))
    out["final_verify_pass"] = bool(res.get("final_verify_pass"))
    out["deliverables"] = res.get("deliverables") or []
    out["sent"] = res.get("sent") or []
    if res.get("run_id"):
        out["run_id"] = str(res["run_id"])

    if timeout_hit["hit"]:
        out["timed_out"] = True
        out["status"] = "failed"
        # int() of the SUM, not the sum of an int(): truncating the margin first
        # made a 1 s deadline with a 0.5 s margin report "1s", i.e. the engine's own
        # deadline — the one number this message must not claim.
        out["reason"] = ("the swarm exceeded its %ds deadline and was killed"
                         % int(deadline + SWARM_MARGIN_SECS))
    if out["lease_lost"]:
        out["status"] = "failed"
        out["reason"] = ((out["reason"] + "; ") if out["reason"] else "") + \
            "the server reclaimed this command while it was running"
    if not res:
        # The engine died without publishing its terminal result. The operator has
        # had no 🎉 and no ❌, so say something honest here rather than leaving the
        # chat ending on a 🔨 — a silent success is indistinguishable from the
        # failure it replaced.
        if not out["reason"]:
            out["reason"] = ("the swarm engine published no result (exit %s)" % rc)
        detail = (out["stderr"] or "").strip() or out["reason"]
        stream._emit(EVENT_MESSAGE,
                     "❌ Swarm crashed: %s" % str(detail)[:400], source="swarm")

    out["ok"] = (out["status"] == "completed")
    out["summary"] = "🐝 Swarm %s — %d/%d task(s) verified in %s" % (
        "complete" if out["ok"] else "failed",
        out["tasks_passed"], out["tasks_total"], out["workdir"])
    try:
        fin = stream.finish()
        out["events_sent"] = int(fin.get("events_sent") or 0)
        out["seq_max"] = int(fin.get("seq_max") or 0)
    except Exception:
        pass
    return out


def _ack_swarm(cmd_id, mission, res):
    """One ack for one mission.

    kind="swarm" is what tells the Worker to store ui_state.last_swarm_status and
    render the swarm summary, instead of the AI renderer (kind="ai") or the plain
    header/body pair. The bubbles already went to the chat through /events, so the
    ack must not send them again.
    """
    res = res if isinstance(res, dict) else {}
    post_ack({
        "id": cmd_id,
        "kind": "swarm",
        "status": "completed" if res.get("status") == "completed" else "failed",
        "chat_id": os.environ.get("C2_CHAT_ID") or None,
        "command": str(mission or "")[:2000],
        "cwd": str(res.get("workdir") or ""),
        "exit_code": 0 if res.get("status") == "completed" else 1,
        "duration_ms": int(float(res.get("secs") or 0) * 1000),
        "body": str(res.get("summary") or ""),
        # The bubbles were delivered and confirmed by /events, one per logical
        # event. The Worker must not re-send the summary as a second message.
        "answer_streamed": bool(res.get("bubbles")),
        "events_sent": int(res.get("events_sent") or 0),
        "swarm": _swarm_status(res, res.get("workdir")),
        "swarm_detail": {
            "run_id": str(res.get("run_id") or ""),
            "reason": str(res.get("reason") or "")[:400],
            "model": str(res.get("model") or ""),
            "thinking": str(res.get("thinking") or ""),
            "bubbles": int(res.get("bubbles") or 0),
            "degraded": bool(res.get("degraded")),
            "timed_out": bool(res.get("timed_out")),
            "lease_lost": bool(res.get("lease_lost")),
            "lease": res.get("lease") or {},
            "final_verify_pass": bool(res.get("final_verify_pass")),
            "deliverables": res.get("deliverables") or [],
            "sent": res.get("sent") or [],
        },
    })


def _swarm_report(cmd_id, workdir=None, send_file=True):
    """Send the last run's REPORT.md.

    Unlike the control card — which the Worker renders passively from ui_state, so
    a parked box is never woken just to draw a menu — this reads a file off the
    node's disk, so it legitimately needs the machine up.
    """
    cwd = str(workdir or get_cwd())
    path = os.path.join(cwd, SWARM_REPORT_REL)
    if not os.path.isfile(path):
        ack_notice(cmd_id,
                   "📋 No swarm report at <code>%s</code> yet — run a mission first."
                   % _html_escape(path), kind="html")
        return {"ok": False, "reason": "no report", "path": path}
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            body = f.read()
    except Exception as e:
        ack_notice(cmd_id, "📋 Could not read the swarm report: %s"
                   % _html_escape(str(e)[:200]), kind="html")
        return {"ok": False, "reason": "unreadable", "path": path}
    clipped = body[:SWARM_REPORT_MAX_CHARS]
    more = ("\n\n<i>… truncated — the full report is %d characters; the file is "
            "attached.</i>" % len(body)) if len(body) > len(clipped) else ""
    ack_notice(cmd_id,
               "📋 <b>Swarm report</b> — <code>%s</code>\n\n<pre>%s</pre>%s"
               % (_html_escape(cwd), _html_escape(clipped), more), kind="html")
    sent = {"ok": False}
    if send_file and len(body) > len(clipped):
        # Only worth an upload when the chat copy is incomplete: sending the same
        # text twice costs a Telegram call and clutters the chat.
        sent = tg_send_file(path, caption="🐝 Swarm report — %s" % cwd)
    return {"ok": True, "path": path, "chars": len(body), "sent": sent}


def _handle_ai_turn(prompt, progress=None):
    """Full AI turn with automatic quota-wall recovery.

    Delivery contract (v9.0): every logical block the model produces — a thought,
    a tool call, a piece of prose — is delivered as its OWN standalone Telegram
    message, in the order it happened, through `EventStream`. The single ack that
    closes the turn carries the stream's summary (`answer_streamed`) so the Worker
    knows the answer is already in the chat and does not send it a second time; if
    the stream delivered nothing, the Worker's Phase 7 fallback still does.
    """
    state = _load_ai_state()
    # One authoritative read for the whole turn: model, reasoning level and temp
    # mode all come from here, so they cannot disagree with each other mid-turn.
    cs = _client_state(force=True)
    session_id = state.get("session_id") or ""
    wall_hit = False
    rotated = False
    exhausted = False

    model_used = _active_model() or DEFAULT_MODEL_ID

    # Phase 10 Clause 4: prepend the operator's pinned instructions. Composed ONCE
    # here so the model-fallback retry below sends the same wrapped prompt -- a
    # retry that dropped the pin would silently change the rules mid-task. The ack
    # keeps carrying the RAW prompt, so the operator's own message is never shown
    # back to them with scaffolding attached.
    full_prompt = _compose_prompt(prompt, str((cs or {}).get("pinned_instructions") or ""))
    # No diagnostic here, deliberately. The first draft set a `pinned_applied`
    # flag and printed it; guardian.py spawns the daemon with
    # stdout=subprocess.DEVNULL, so that line was read by nobody, and printing to
    # STDERR instead is not free either -- the guardian treats stderr activity as
    # its liveness signal, so a per-turn write there would muddy the stall
    # detector it exists to run.
    #
    # The evidence that the pin reached the model is observable where it already
    # lands: the composed prompt is what the model reasons about, so a turn with
    # reasoning enabled quotes the header back in its own 💭 bubble. verify-phase10
    # G1 asserts exactly that, plus that no bubble presents the composed prompt as
    # the operator's message. A log line would have been a weaker claim.
    #
    # `cmd_id` is deliberately not referenced in this function either: it is not a
    # parameter here. The first draft of that removed print used it, which is a
    # NameError on the first pinned turn -- `ast.parse` cannot see it (scope is not
    # syntax) and the offline harness only calls the pure helpers, so
    # tests/p10_names.py now checks every scope statically.

    # Phase 9: ONE stream for the whole turn. It is created here rather than
    # inside _run_ouc because the model-fallback retry below spawns a second
    # `ouc run`, and a fresh stream would restart `seq` at 1 — colliding with the
    # idempotency keys the first leg already spent, so the Worker would swallow
    # the retry's bubbles as duplicates.
    stream = EventStream(progress=progress, session_id=session_id)

    result = _run_ouc(full_prompt, session_id, progress=progress, stream=stream)

    # A model the account cannot use fails immediately with a provider/auth
    # error, not a quota wall. Fall back to the default free model once, and say
    # so, instead of leaving the operator with an opaque error.
    model_fallback = ""
    if (not result["wall"] and not result["answer"] and result.get("error")
            and _active_model() and _active_model() != DEFAULT_MODEL_ID):
        failed_model = _active_model()
        # Phase 9.1: the retry passes its model PER CALL and writes no state.
        # `_active_model()` now reads the Worker, so the old `_set_active_model("")`
        # was already stale by the time the retry read it back -- the "fallback"
        # re-ran the very model that had just failed. And the
        # `_set_active_model(failed_model)` in the else branch existed only to undo
        # a write that never took effect. Persisting a per-turn experiment was
        # always wrong; it just took an authoritative Worker to expose it.
        retry = _run_ouc(full_prompt, result["session_id"] or session_id, progress=progress,
                         stream=stream, model="")
        if retry["answer"]:
            model_used = DEFAULT_MODEL_ID
            model_fallback = failed_model
            result = retry
            if progress:
                progress.model_fallback(failed_model, DEFAULT_MODEL_ID)

    if result["wall"]:
        wall_hit = True
        # ouc already did the work: it classified the quota wall, ran
        # rotate_until_healthy() (rotate-keys -> fresh registration -> Psiphon) and
        # re-invoked the SAME session on the SAME model until it succeeded or its
        # own bounded budget ran out. Its result is authoritative, so this branch
        # must NOT rotate or retry again -- doing so was the old bug, and doubling
        # a 90s rotation in the daemon is what pushed turns past C2_AI_TIMEOUT.
        rotated = bool(result.get("rotated"))
        if progress and not rotated:
            # The wall fired but ouc could not recover within its budget. Say so
            # plainly rather than pretending the turn was fine.
            progress.wall(os.environ.get("OUC_BACKEND", "") or "")
        if progress and rotated:
            try:
                progress.milestone("⚡ Quota wall recovered", event="recovered", urgent=True)
            except Exception:
                pass
        if not rotated:
            exhausted = True
        # MODEL LOCK: a quota wall must never change the model. Record what we
        # kept so the suite can assert the lock instead of trusting the comment.
        locked_model = result.get("model") or _active_model()
        if locked_model and _active_model() and locked_model != _active_model():
            print(f"[c2] model drift on wall: {_active_model()} -> {locked_model}", flush=True)

    # Finish the stream BEFORE anything else this turn may put in the chat: the
    # [TG_SEND:…] attachment handling below sends a real document, and a document
    # that arrives before the message bubble that announced it is out of order by
    # definition. finish() flushes the tail block and then blocks until every
    # queued bubble has been delivered, so the ack can never overtake the stream.
    events = stream.finish()

    summ = _ouc_summary()
    new_state = {
        "session_id": result["session_id"] or session_id,
        "turn_count": int(state.get("turn_count") or 0) + 1,
        "last_egress_ip": summ.get("egress_ip") or state.get("last_egress_ip") or "",
        "last_backend": summ.get("backend") or state.get("last_backend") or "",
    }
    _save_ai_state(new_state)

    # Clause 2.2: keep the catalogue fresh after every AI turn. This is the only
    # moment the daemon knows a NEW session may exist, and a stale catalogue is
    # what makes a switcher useless.
    try:
        sync_sessions_to_worker()
    except Exception:
        pass

    answer = result["answer"]

    # ---------------------------------------------------------------
    # Clause 1.3: the AI can ask for a real file delivery.
    # ---------------------------------------------------------------
    # Two mechanisms, both honoured here:
    #   * the `tg-send` CLI is on PATH and the model is told about it, which is
    #     the primary path and needs no parsing; and
    #   * a literal [TG_SEND:<path>] directive in the reply, which covers models
    #     that describe the action instead of performing it.
    # Either way the file lands in the chat as a real attachment next to the
    # answer, and the directive is stripped from the delivered text so the
    # operator never sees plumbing.
    sent_files = []
    for m in re.finditer(r"\[TG_SEND:([^\]]+)\]", answer or ""):
        target = m.group(1).strip()
        if target:
            r = tg_send_file(target, caption=f"📤 <code>{_html_escape(target)}</code>")
            if r.get("ok"):
                sent_files.append({"path": target, "size": r.get("size")})
    if sent_files:
        answer = re.sub(r"\[TG_SEND:[^\]]+\]", "", answer).strip()
        answer = (answer + "\n\n" if answer else "") + "\n".join(
            f"📤 <code>{_html_escape(f['path'])}</code> ({f['size']} bytes) sent to this chat."
            for f in sent_files)

    if not answer:
        if exhausted:
            answer = ("The model could not be reached on any available egress. "
                      "Every backend hit its free-usage limit.")
        elif result["error"]:
            answer = f"The model returned an error: {result['error']}"
        else:
            answer = "(the model returned an empty response)"

    return {
        "answer": answer,
        "session_id": new_state["session_id"],
        "egress_ip": summ.get("egress_ip") or "",
        "backend": summ.get("backend") or "",
        "blacklisted": summ.get("blacklisted") or 0,
        "wall_hit": wall_hit,
        "rotated": rotated,
        "new_block": result.get("new_block") or "",
        "model_kept": result.get("model") or _active_model(),
        "exhausted": exhausted,
        # The daemon is the only side that knows whether this was the first
        # turn of a conversation (turn_count is incremented above).
        "first_turn": int(state.get("turn_count") or 0) == 0,
        "wall_count": int(state.get("wall_count") or 0) + (1 if wall_hit else 0),
        "secs": result.get("secs", 0),
        "model": model_used,
        "model_fallback": model_fallback,
        # Milestone history, recorded by bot_outbox in the SAME single ack write
        # rather than as one row per tick.
        "milestones": (progress.events if progress else []),
        "milestone_count": (len(progress.events) if progress else 0),
        "progress_edits": (progress.edits if progress else 0),
        "anchor_message_id": (progress.anchor_id if progress else None),
        "files_sent": sent_files,
        # Clause 1: Message 2 is the trace message, distinct from the answer.
        # `had_trace` tells the Worker whether Message 2 already exists, which is
        # what decides between overwriting the anchor and sending a fresh answer.
        "trace_message_id": (progress.message_id if progress else None),
        "had_trace": bool(progress.had_trace) if progress else False,
        "trace_lines": len(progress.trace_lines) if progress else 0,
        # Phase 9: the event stream's own tally is authoritative for these three
        # (progress.counts is the same data recorded on the way past).
        "events": events,
        "answer_streamed": bool(events.get("answer_streamed")),
        "events_sent": int(events.get("events_sent") or 0),
        "events_failed": int(events.get("events_failed") or 0),
        "event_seq_max": int(events.get("seq_max") or 0),
        "event_errors": events.get("delivery_errors") or [],
        "thoughts": int(events.get("thoughts") or 0),
        "thoughts_from_store": int(events.get("thoughts_from_store") or 0),
        "tools": int(events.get("tools") or 0),
        "tool_names": events.get("tool_names") or [],
        "intermediates": int(events.get("messages") or 0),
        # Phase 9.1: what was actually bound, so the Worker's header can show it
        # and a drift against the stored level is reported instead of guessed at.
        "thinking_level": result.get("thinking_level") or "off",
        "temp_session_mode": int(cs.get("temp_session_mode") or 0) == 1,
    }


def _ack_ai(cmd_id, prompt, res):
    """Single ack for an AI turn — kind="ai" is what tells the Worker to skip
    the terminal header/body pair and use the clean AI renderer."""
    payload = {
        "id": cmd_id,
        "kind": "ai",
        "status": "completed",
        "chat_id": os.environ.get("C2_CHAT_ID") or None,
        "command": prompt,
        "body": res["answer"],
        "exit_code": 0,
        "duration_ms": int(res.get("secs", 0) * 1000) if res.get("secs") else None,
        "egress_ip": res.get("egress_ip", ""),
        "backend": res.get("backend", ""),
        "blacklisted": res.get("blacklisted", 0),
        "session_id": res.get("session_id", ""),
        "quota_wall": bool(res.get("wall_hit")),
        "backends_exhausted": bool(res.get("exhausted")),
        "rotated": bool(res.get("rotated")),
        "first_turn": bool(res.get("first_turn")),
        "wall_count": res.get("wall_count", 0),
        "model": res.get("model") or "",
        "model_fallback": res.get("model_fallback") or "",
        # Milestone history and the anchor to edit into the final answer, so the
        # whole turn is recorded in ONE bot_outbox row and delivered by ONE edit.
        "milestones": res.get("milestones") or [],
        "milestone_count": res.get("milestone_count", 0),
        "anchor_message_id": res.get("anchor_message_id"),
        # Phase 8: files the model handed to tg-send during this turn. Dropped
        # here, the Worker never learned a document had been delivered and the
        # turn looked like it produced no attachment.
        "files_sent": res.get("files_sent") or [],
        # Phase 9: the answer already went to the chat as its own `message`
        # bubble, delivered and confirmed by /events. The Worker must NOT send it
        # again. This is True only when the final bubble was actually accepted by
        # Telegram, so a failed stream still falls back to the ack path and the
        # operator is never left without an answer.
        "answer_streamed": bool(res.get("answer_streamed")),
        "events_sent": int(res.get("events_sent") or 0),
        "events_failed": int(res.get("events_failed") or 0),
        "event_seq_max": int(res.get("event_seq_max") or 0),
        "thoughts": int(res.get("thoughts") or 0),
        "thoughts_from_store": int(res.get("thoughts_from_store") or 0),
        "tool_names": res.get("tool_names") or [],
        # Phase 9.1 Clause 1: the Worker renders this in the egress header
        # (🧠 model · 💭 level). It is informational -- /ack must NOT write
        # active_model or thinking_level back, which is the MODEL LOCK.
        "thinking_level": res.get("thinking_level") or "off",
    }
    post_ack(payload)


# =============================================================================
# PHASE 8 — native in-chat Telegram file I/O + session catalogue
# =============================================================================
# Stage 1 findings that shaped this code (all measured on the live node):
#
#   * R2 is unavailable on this account (API error 10042, "enable R2 through the
#     Dashboard" == needs a payment method). A KV namespace DID create with zero
#     payment method, and its 25 MiB per-value ceiling was confirmed empirically
#     (26 MiB -> code 10024, 24 MiB -> OK). Neither is used to store file bytes:
#     Telegram holds the blob, we hold a 13-column metadata row.
#
#   * opencode 1.19.6 keeps conversations in SQLite at
#     /root/.local/share/opencode/opencode.db:
#         session(id, title, directory, time_created, time_updated, model, ...)
#         message(id, session_id, time_created, time_updated, data JSON)
#         part(id, message_id, session_id, data JSON)
#     part.data.type is one of step-start | step-finish | text | reasoning | tool.
#     time_* are UNIX MILLISECONDS. Message counts come from the message table.
#     The health probe lives in its own XDG_DATA_HOME (opencode-probe) so it is
#     structurally excluded from every listing here -- that isolation is the
#     Phase 7.1 fix and it is still doing its job.

UPLOADS_DIR = os.path.join(WORKSPACE, "uploads")
_SESS_DB = "/root/.local/share/opencode/opencode.db"
_SESS_WORKDIR = WORKSPACE


def _sanitize_name(name):
    """A filename that cannot escape the uploads directory."""
    name = os.path.basename(str(name or "file.bin")).strip() or "file.bin"
    name = re.sub(r"[^\w.\-+ ()]", "_", name)
    return name[:120]


def _sha256_prefix(path, n=16):
    try:
        h = hashlib.sha256()
        with open(path, "rb") as fh:
            for chunk in iter(lambda: fh.read(1 << 20), b""):
                h.update(chunk)
        return h.hexdigest()[:n]
    except OSError:
        return ""


def tg_send_file(path, caption="", media_type="", timeout=180):
    """Push real bytes into the Telegram chat through the Worker's /upload.

    The daemon never talks to api.telegram.org: it does not hold the bot token,
    and it should not. /upload is bridge-authenticated and does the multipart
    upload, then returns the persistent file_id it stored.
    """
    path = str(path or "").strip()
    if not path:
        return {"ok": False, "error": "no path"}
    if not os.path.exists(path):
        return {"ok": False, "error": f"not found: {path}"}
    if os.path.isdir(path):
        arch = _tar_directory(path)
        if not arch.get("ok"):
            return arch
        path = arch["path"]
    size = os.path.getsize(path)
    if size > 50 * 1024 * 1024:
        return {"ok": False, "error": f"{size} bytes exceeds Telegram's 50 MB bot limit"}

    name = os.path.basename(path)
    # HTTP headers are latin-1 on the wire. A caption containing an emoji (every
    # Phase 8 caption does: "📤 <code>path</code>") raised
    #   'latin-1' codec can't encode character '\U0001f4e4'
    # and the file was never sent -- while the UI had already promised it was
    # "Sending…". Captions are therefore sent base64(UTF-8) in a separate header
    # and decoded by the Worker, so no byte is silently lost or mangled.
    cap_b64 = base64.b64encode((caption or "")[:1000].encode("utf-8")).decode("ascii")
    headers = {
        "Authorization": f"Bearer {BRIDGE_SECRET}",
        "Content-Type": "application/octet-stream",
        "User-Agent": "Codespace-C2-Daemon/8.0",
        # Filenames can be non-ASCII too; keep the wire representation ASCII.
        "X-File-Name": urllib.parse.quote(name, safe=""),
        "X-Caption-B64": cap_b64,
        "X-File-Path": os.path.abspath(path),
        "X-Media-Type": media_type or ("photo" if name.lower().endswith((".png", ".jpg", ".jpeg", ".webp")) else "document"),
        "X-Sha256": _sha256_prefix(path),
    }
    try:
        with open(path, "rb") as fh:
            body = fh.read()
        req = urllib.request.Request(f"{WORKER_URL}/upload", data=body,
                                     headers=headers, method="POST")
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8") or "{}")
    except urllib.error.HTTPError as e:
        try:
            return json.loads(e.read().decode("utf-8") or "{}")
        except Exception:
            return {"ok": False, "error": f"HTTP {e.code}"}
    except Exception as e:
        return {"ok": False, "error": str(e)}


_TAR_EXCLUDES = {".git", "node_modules", "__pycache__", ".venv", ".mypy_cache",
                 ".pytest_cache", "dist", "build"}


def _tar_directory(dirpath, limit=50 * 1024 * 1024):
    """Archive a directory to .tar.gz, skipping the dirs nobody wants tarred.

    Excluding .git/node_modules/__pycache__/.venv is not cosmetic: taring the
    workspace without them is a few MB, with them it is hundreds, and the result
    would never fit Telegram's 50 MB bot limit.
    """
    dirpath = os.path.abspath(dirpath)
    if not os.path.isdir(dirpath):
        return {"ok": False, "error": f"not a directory: {dirpath}"}
    base = os.path.basename(dirpath.rstrip("/")) or "archive"
    out = os.path.join(tempfile.gettempdir(), f"{base}.tar.gz")
    try:
        with tarfile.open(out, "w:gz") as tar:
            for root, dirs, files in os.walk(dirpath):
                dirs[:] = [d for d in dirs if d not in _TAR_EXCLUDES]
                for f in files:
                    full = os.path.join(root, f)
                    rel = os.path.relpath(full, os.path.dirname(dirpath))
                    try:
                        tar.add(full, arcname=rel)
                    except (OSError, ValueError):
                        continue
    except Exception as e:
        return {"ok": False, "error": f"tar failed: {e}"}
    size = os.path.getsize(out)
    if size > limit:
        return {"ok": False, "error": f"archive is {size} bytes, over Telegram's 50 MB limit"}
    return {"ok": True, "path": out, "size": size,
            "excluded": sorted(_TAR_EXCLUDES)}


def _download_from_telegram(file_id, dest_name):
    """Pull an uploaded file's bytes through the Worker's /file/download proxy."""
    os.makedirs(UPLOADS_DIR, exist_ok=True)
    dest = os.path.join(UPLOADS_DIR, _sanitize_name(dest_name))
    url = f"{WORKER_URL}/file/download?file_id={urllib.parse.quote(str(file_id))}"
    req = urllib.request.Request(url, headers={
        "Authorization": f"Bearer {BRIDGE_SECRET}",
        "User-Agent": "Codespace-C2-Daemon/8.0"})
    try:
        with urllib.request.urlopen(req, timeout=180) as resp:
            data = resp.read()
    except urllib.error.HTTPError as e:
        return {"ok": False, "error": f"download HTTP {e.code}"}
    except Exception as e:
        return {"ok": False, "error": str(e)}
    with open(dest, "wb") as fh:
        fh.write(data)
    return {"ok": True, "path": dest, "size": len(data)}


# ---------------------------------------------------------------------------
# Session catalogue (opencode SQLite -> D1)
# ---------------------------------------------------------------------------
def _sess_conn():
    if not os.path.exists(_SESS_DB):
        return None
    try:
        return sqlite3.connect(f"file:{_SESS_DB}?mode=ro", uri=True, timeout=5)
    except sqlite3.Error:
        return None


def list_sessions(limit=20):
    """Real operator sessions only.

    Deliberately excludes anything whose directory is not the workspace: the
    ouc health probe runs under /opt/c2probe and /root with its own data dir,
    and those sessions are not conversations the operator ever had.
    """
    conn = _sess_conn()
    if not conn:
        return []
    out = []
    try:
        # The directory filter MUST be in SQL, not applied afterwards in Python.
        # Measured: the newest rows on this node were probe/scratch sessions
        # (/opt/c2probe, /root), so a "fetch top N then filter" returned ZERO
        # real sessions -- the limit had already been consumed by rows that were
        # about to be discarded.
        rows = conn.execute(
            """SELECT s.id, s.title, s.directory, s.time_updated,
                      (SELECT COUNT(*) FROM message m WHERE m.session_id = s.id) AS msgs,
                      (SELECT COALESCE(json_extract(p.data,'$.text'),'') FROM part p
                        WHERE p.session_id = s.id
                          AND json_extract(p.data,'$.type') = 'text'
                          AND json_extract(p.data,'$.text') NOT LIKE '%Reply with exactly%'
                        ORDER BY p.time_created ASC LIMIT 1) AS first_text
               FROM session s
               WHERE s.parent_id IS NULL
                 AND (s.directory = ? OR s.directory LIKE ?)
                 AND s.directory NOT LIKE '%opencode-probe%'
               ORDER BY s.time_updated DESC LIMIT ?""",
            (_SESS_WORKDIR, _SESS_WORKDIR + "/%", int(limit))
        ).fetchall()
    except sqlite3.Error:
        return []
    finally:
        conn.close()
    for sid, title, directory, updated, msgs, first_text in rows:
        if not _sess_relevant(directory):
            continue
        preview = (first_text or "").strip().replace("\n", " ")
        if preview.lower().startswith(('"', "“")):
            preview = preview.strip('"“”')
        out.append({
            "id": sid,
            "title": (title or "").strip(),
            "preview": preview[:200],
            "msg_count": int(msgs or 0),
            "updated_at": int(updated or 0),
            "directory": directory or "",
        })
    return out


def _sess_relevant(directory):
    """Is this session one the operator actually had?"""
    d = str(directory or "")
    if not d:
        return True
    if "opencode-probe" in d:
        return False
    # The probe's scratch dirs (see Phase 7.1) are not operator conversations.
    if d.rstrip("/") in ("/opt/c2probe", "/root", "/tmp"):
        return False
    return d.rstrip("/") == _SESS_WORKDIR.rstrip("/") or d.startswith(_SESS_WORKDIR)


def sync_sessions_to_worker(limit=20):
    """Push the catalogue to D1 so the card renders even while Shutdown."""
    sessions = list_sessions(limit)
    try:
        api_request("/progress", method="POST", data={
            "sessions_catalogue": sessions,
            # The daemon is the only side that talks to opencode, so it is the
            # only side that KNOWS which session is active. Reporting it here
            # removes the Worker's need to guess: it used to fall back to "the
            # newest entry in the catalogue", which resurrected the conversation
            # the operator had just abandoned with 🔄 New Chat (the abandoned
            # session is still in the catalogue, so it looked valid).
            "active_session_id": (_load_ai_state().get("session_id") or ""),
            "chat_id": os.environ.get("C2_CHAT_ID") or "",
            **_temp_receipt(),
        })
    except Exception as e:
        print(f"[c2] session sync failed: {e}", flush=True)
    return sessions


def _temp_receipt():
    """The extra /progress fields a Temporary Session needs.

    While temp mode is armed, the session this turn created IS the thing that has
    to be purged on exit. Reporting it here -- and only here, from the side that
    actually owns the opencode session -- is what lets the Worker name it in the
    👻 card and later hand back an exact `sess:temp:purge:<id>`.

    The purge is then confirmed by absence: this same push carries a catalogue
    built by scanning the node's own store, so the Worker clears its receipt only
    once the id is no longer in it. A failed delete therefore stays visible on
    screen instead of being reported as a success.
    """
    try:
        cs = _client_state()
        if int(cs.get("temp_session_mode") or 0) != 1:
            return {}
        sid = str(_load_ai_state().get("session_id") or "")
        return {"temp_session_id": sid} if sid else {}
    except Exception:
        return {}


def export_session_markdown(session_id, limit=400):
    """A clean Markdown transcript of one session."""
    conn = _sess_conn()
    if not conn:
        return {"ok": False, "error": "opencode.db not found"}
    lines = [f"# opencode session `{session_id}`", ""]
    try:
        meta = conn.execute(
            "SELECT title, time_created, time_updated, model, directory FROM session WHERE id=?",
            (session_id,)).fetchone()
        if not meta:
            return {"ok": False, "error": "session not found"}
        title, created, updated, model, sdir = meta
        # Same guard as the listing: never export a probe/scratch conversation,
        # even if an id is passed explicitly.
        if not _sess_relevant(sdir):
            return {"ok": False,
                    "error": f"refusing to export a non-operator session (dir {sdir})"}
        def ts(ms):
            try:
                return datetime.datetime.utcfromtimestamp(int(ms) / 1000).strftime("%Y-%m-%d %H:%M:%SZ")
            except Exception:
                return "?"
        lines += [f"**Title:** {title or '(untitled)'}  ",
                  f"**Created:** {ts(created)}  ",
                  f"**Updated:** {ts(updated)}  ",
                  f"**Model:** {model or '?'}", "", "---", ""]
        rows = conn.execute(
            """SELECT m.id, m.session_id, json_extract(m.data,'$.role') AS role,
                      m.time_created
               FROM message m WHERE m.session_id=? ORDER BY m.time_created ASC LIMIT ?""",
            (session_id, int(limit))).fetchall()
        for mid, _sid, role, mtime in rows:
            who = "🧑 **User**" if role == "user" else "🤖 **Assistant**"
            lines.append(f"### {who} · {ts(mtime)}")
            lines.append("")
            parts = conn.execute(
                """SELECT json_extract(data,'$.type'), data FROM part
                   WHERE message_id=? ORDER BY time_created ASC""", (mid,)).fetchall()
            for ptype, pdata in parts:
                try:
                    pj = json.loads(pdata) if isinstance(pdata, str) else (pdata or {})
                except Exception:
                    continue
                if ptype == "text":
                    txt = str(pj.get("text") or "").strip()
                    if txt:
                        lines.append(txt)
                        lines.append("")
                elif ptype == "tool":
                    tool = pj.get("tool") or (pj.get("state") or {}).get("tool") or "tool"
                    lines.append(f"*🔧 tool: `{tool}`*")
                    lines.append("")
            lines.append("---")
            lines.append("")
    except sqlite3.Error as e:
        return {"ok": False, "error": f"sqlite: {e}"}
    finally:
        conn.close()
    md = "\n".join(lines).strip() + "\n"
    out = os.path.join(tempfile.gettempdir(), f"session-{session_id[:16]}.md")
    with open(out, "w", encoding="utf-8") as fh:
        fh.write(md)
    return {"ok": True, "path": out, "bytes": len(md.encode("utf-8"))}


def main():
    running_name = os.environ.get("CODESPACE_NAME", "Unknown-Node")
    if not BRIDGE_SECRET:
        print(f"FATAL: no BRIDGE_SECRET (env or {SECRET_FILE})", flush=True)
        raise SystemExit(2)

    ack_notice(
        "init",
        f"Codespace Daemon v3.0 (Native PTY) Online\nNode: {running_name}",
        kind="init",
    )

    # Startup recovery. If this process is a respawn after a crash, the command the
    # previous instance had claimed is stranded in 'claimed' and would otherwise
    # wait for the 5-minute Worker reaper. Ask the Worker now so the operator hears
    # about it immediately, and so the very next command can run against a clean
    # queue. Best-effort: a failure here must never stop the daemon from starting.
    try:
        # max_age_secs=0: this process just started, so every existing 'claimed' row
        # belongs to the daemon that died. Reaping immediately is what turns a
        # kill -9 into a clean "daemon restarted mid-command" notice instead of a
        # command that silently looks stuck for five minutes.
        rec = api_request("/agent/reap", method="POST",
                          data={"reason": "daemon restarted mid-command",
                                "max_age_secs": 0}, timeout=15)
        n = int((rec or {}).get("reaped") or 0)
        if n:
            print(f"[c2] recovered {n} orphaned claimed command(s) at startup", flush=True)
    except Exception as e:
        print(f"[c2] startup reap skipped: {e}", flush=True)

    shell = PersistentPtyShell()
    job_running = False
    active_cmd_id = None
    active_cmd_text = ""
    job_start_time = 0.0
    last_output_time = 0.0
    preview_sent_len = -1
    last_activity = time.time()   # drives adaptive polling

    while True:
        try:
            if job_running:
                got_new = shell.read_available()
                if got_new:
                    last_output_time = time.time()

                done, ec, out = shell.extract_status(active_cmd_id)
                if done:
                    dur = (time.time() - job_start_time) * 1000.0
                    ack_result(active_cmd_id, ec, get_cwd(), active_cmd_text, out, dur)
                    job_running = False
                    active_cmd_id = None
                    last_activity = time.time()
                else:
                    now = time.time()

                    # Watchdog: interactive job with no output for too long.
                    if STALL_TIMEOUT > 0 and (now - last_output_time) > STALL_TIMEOUT:
                        ec, stalled_out = shell.cancel(active_cmd_id)
                        dur = (time.time() - job_start_time) * 1000.0
                        post_ack({
                            "id": active_cmd_id, "kind": "cancel", "status": "cancelled",
                            "exit_code": ec, "cwd": get_cwd(),
                            "command": active_cmd_text,
                            "body": (redact_and_clean(stalled_out) + "\n\n"
                                     f"[stalled {int(STALL_TIMEOUT)}s with no output — auto-cancelled "
                                     "so the bridge could not swallow new commands as stdin]"),
                            "duration_ms": int(dur),
                        })
                        job_running = False
                        active_cmd_id = None
                        last_activity = time.time()
                        continue

                    clean_so_far = redact_and_clean(out).strip()
                    idle_wait = bool(clean_so_far) and (now - last_output_time >= PROMPT_IDLE)
                    long_run = (now - job_start_time >= PREVIEW_GAP)
                    if (idle_wait or long_run) and len(clean_so_far) != preview_sent_len:
                        preview_sent_len = len(clean_so_far)
                        shown = clean_so_far[-3000:] if clean_so_far else "(Running...)"
                        ack_preview(active_cmd_id, get_cwd(), active_cmd_text, shown)

            # A pull that moved HEAD waits here until nothing is in flight,
            # then hands the process over (execv keeps the PID).
            _maybe_reexec(job_running)

            # Long-poll when idle so pickup is instant without burning quota;
            # short-poll while a job runs so stdin/cancel stay responsive.
            job = api_request(
                f"/poll?wait={0 if job_running else 20}", method="GET", timeout=30
            )
            if job and "id" in job:
                last_activity = time.time()
                cmd_id = job["id"]
                cmd_text = job["command"].strip()

                # The Worker attaches a short-lived git credential for jobs that
                # need to self-update. It is used once and never logged.
                if job.get("git_token"):
                    _install_git_credential(job["git_token"])
                    os.environ["C2_GIT_TOKEN"] = job["git_token"]

                # ---- PHASE 4: AI session reset -----------------------
                # The Worker clears its D1 copy, but the daemon is the side that
                # actually holds the opencode session id, so the reset has to
                # land here too. Without this, /new only looked like a reset.
                if cmd_text == "new:":
                    _save_ai_state({"session_id": "", "turn_count": 0,
                                    "last_egress_ip": "", "last_backend": ""})
                    ack_notice(cmd_id, "AI session reset on the daemon.")
                    continue

                # ---- PHASE 4: git-synced command ----------------------
                # "git:<cmd>" means: pull the repo first, then run <cmd> in the
                # updated tree. This is how the Codespace self-updates without
                # a GitHub credential baked into the image.
                if cmd_text.startswith("git:"):
                    inner = cmd_text[4:].strip()
                    ok, detail = _git_sync()
                    if not ok:
                        post_ack({"id": cmd_id, "kind": "notice",
                                  "body": "git sync FAILED\n" + detail})
                        continue
                    if not inner:
                        post_ack({"id": cmd_id, "kind": "notice",
                                  "body": "git sync ok\n" + detail})
                        continue
                    # Fall through to the NORMAL command path with the prefix
                    # stripped. Starting the job by hand here bypassed the
                    # end-marker bookkeeping and left the PTY looking busy, so
                    # the stall watchdog cancelled a command that had actually
                    # finished. Reusing the standard path avoids that entirely.
                    cmd_text = inner

                # ---- PHASE 10 CLAUSE 2: projects -------------------------
                # Control-plane commands: none of these may run through the PTY,
                # because a PTY job would make the shell look busy and the stall
                # watchdog would cancel work that had actually finished.
                if cmd_text == "proj:refresh":
                    lst = _discover_projects()
                    _report_projects(cmd_id, f"🔄 Rescanned {WORKSPACES_ROOT}/ — "
                                             f"{len(lst)} project(s)")
                    continue

                if cmd_text == "proj:git":
                    # kind=html: _git_summary already escapes its own content, and
                    # the "notice" kind would escape it a second time and show the
                    # operator raw &lt;code&gt; tags.
                    ack_notice(cmd_id, _git_summary(), kind="html")
                    continue

                if cmd_text.startswith("proj:use:"):
                    pname = cmd_text[len("proj:use:"):]
                    ppath = os.path.join(WORKSPACES_ROOT, pname)
                    if not PROJECT_SLUG_RE.match(pname) or not _under_workspaces(ppath):
                        # get_cwd(), NOT _active_workdir(): D1 still holds the
                        # optimistic switch this failure is rejecting, so reading it
                        # back would confirm the very thing that failed.
                        _report_projects(cmd_id, f"❌ Refusing project name '{pname[:64]}'",
                                         active=get_cwd())
                        continue
                    if not os.path.isdir(ppath):
                        _report_projects(cmd_id,
                                         f"❌ {ppath} does not exist — create it with ➕ New Project",
                                         active=get_cwd())
                        continue
                    _cd_pty(shell, ppath)
                    _report_projects(cmd_id, f"📂 Active project: {ppath}", active=ppath)
                    continue

                if cmd_text.startswith("proj:create:"):
                    pname = cmd_text[len("proj:create:"):]
                    cok, cmsg, cpath = _proj_create(pname)
                    if not cok:
                        _report_projects(cmd_id, f"❌ {cmsg}", active=get_cwd())
                        continue
                    _cd_pty(shell, cpath)
                    _report_projects(cmd_id, f"✅ {cpath} — {cmsg}", active=cpath)
                    continue

                if cmd_text.startswith("proj:clone:"):
                    cspec = cmd_text[len("proj:clone:"):]
                    kok, kmsg, kpath = _proj_clone(cspec)
                    if not kok:
                        _report_projects(cmd_id, f"❌ {kmsg}", active=get_cwd())
                        continue
                    _cd_pty(shell, kpath)
                    _report_projects(cmd_id, f"✅ {kpath} — {kmsg}", active=kpath)
                    continue

                # ---- PHASE 10 CLAUSE 3: preview tunnels --------------------
                if cmd_text == "prev:status":
                    _report_previews(cmd_id, "")
                    continue

                if cmd_text.startswith("prev:start:"):
                    parg = cmd_text[len("prev:start:"):]
                    pok, pmsg, purl = _preview_start(parg)
                    if pok:
                        _report_previews(cmd_id, f"🌍 :{parg} → {purl}")
                    else:
                        _report_previews(cmd_id, f"❌ {pmsg}")
                    continue

                if cmd_text.startswith("prev:stop:"):
                    parg = cmd_text[len("prev:stop:"):]
                    if parg == "all":
                        stopped = _preview_stop_all()
                        _report_previews(cmd_id, f"🛑 Stopped {stopped} tunnel(s)")
                        continue
                    if not re.fullmatch(r"\d+", parg):
                        _report_previews(cmd_id, f"❌ '{parg[:20]}' is not a port number")
                        continue
                    sok, smsg = _preview_stop(int(parg))
                    _report_previews(cmd_id, ("🛑 " + smsg) if sok else ("❌ " + smsg))
                    continue

                # ---- PHASE 11 CLAUSES 1 & 2: the swarm -------------------
                # Control-plane, and explicitly NOT a PTY job: a mission runs for
                # tens of minutes, and a PTY job would make the shell look busy so
                # the stall watchdog would cancel work that had actually finished.
                # The same reason an `ai:` turn never touches the PTY.
                if cmd_text == "swarm:report":
                    try:
                        _swarm_report(cmd_id)
                    except Exception as e:
                        ack_notice(cmd_id, "📋 Swarm report failed: %s" % str(e)[:200])
                    continue

                if cmd_text.startswith("swarm:run:"):
                    mission = cmd_text[len("swarm:run:"):]
                    if not mission.strip():
                        ack_notice(cmd_id,
                                   "🐝 A swarm needs a mission — /swarm <what to build>")
                        continue
                    try:
                        # TurnProgress.open() is a documented no-op: the Worker's ⏳
                        # is the only placeholder, and the first swarm bubble
                        # deletes it. A daemon-side anchor would be a second
                        # placeholder nobody ever removes.
                        _prog = TurnProgress(
                            os.environ.get("C2_CHAT_ID") or "",
                            "🐝 <b>Swarm working…</b>", cmd_id=cmd_id)
                        _prog.open()
                        _ack_swarm(cmd_id, mission,
                                   _handle_swarm_run(mission, cmd_id=cmd_id,
                                                     progress=_prog))
                    except Exception as e:
                        # Never leave a command unacked: an unacked row is what the
                        # reaper turns into "Daemon restarted mid-command".
                        post_ack({"id": cmd_id, "kind": "swarm", "status": "failed",
                                  "command": mission[:2000], "exit_code": 1,
                                  "cwd": get_cwd(),
                                  "body": "The swarm failed: %s" % str(e)[:300],
                                  "swarm": _swarm_status({"status": "failed"},
                                                         get_cwd())})
                    continue

                # ---- PHASE 5: model / network / keepalive ---------------
                # These are control-plane commands: they change how AI turns
                # behave, so they must not run through the PTY.
                if cmd_text == "model:refresh":
                    models = _discover_models()
                    if models:
                        api_request("/models", method="POST", data={
                            "models": models,
                            "source": f"opencode models {MODEL_PROVIDER} --verbose"})
                        ack_notice(cmd_id, f"🧠 Model catalog refreshed: {len(models)} models")
                    else:
                        ack_notice(cmd_id, "🧠 Could not read `opencode models`; "
                                           "keeping the cached catalog.", status="completed")
                    continue

                if cmd_text.startswith("net:mode:"):
                    res = _net_switch(cmd_text.split(":", 2)[2])
                    ack_notice(cmd_id, _net_report(res), kind="html")
                    continue

                if cmd_text.startswith("net:region:"):
                    res = _net_region(cmd_text.split(":", 2)[2])
                    ack_notice(cmd_id, _net_report(res), kind="html")
                    continue

                if cmd_text == "net:doctor":
                    d = _net_doctor()
                    ack_notice(cmd_id,
                        "🩺 <b>NETWORK DOCTOR</b>\n"
                        f"bridge: {'open' if d['bridge_open'] else 'CLOSED'}\n"
                        f"socks: {'open' if d['socks_open'] else 'CLOSED'}\n"
                        f"backend: {d['backend'] or '?'}\n"
                        f"egress: {d['egress'] or '—'}\n"
                        f"carries traffic: {'YES' if d['reachable'] else 'NO'}")
                    continue

                if cmd_text.startswith("keepalive:on:"):
                    hours = float(cmd_text.split(":", 2)[2] or 10)
                    started = _keepalive_start(hours)
                    ack_notice(cmd_id,
                        f"🏃 Keep-Alive heartbeat {'started' if started else 'already running'} "
                        f"for {hours:g}h (every {KEEPALIVE_INTERVAL // 60} min)")
                    continue

                if cmd_text == "keepalive:off":
                    _keepalive_stop()
                    ack_notice(cmd_id, "⏹ Keep-Alive heartbeat stopped")
                    continue

                # ---- PHASE 4: AI mode ----------------------------------
                # ===========================================================
                # PHASE 8 — file commands (Clause 1) and sessions (Clause 2)
                # ===========================================================
                if cmd_text.startswith("file:in:"):
                    # Inbound upload. The Worker already stored the metadata and
                    # queued this command; here we pull the bytes and then hand
                    # the file to the shell or the model depending on the mode.
                    try:
                        payload = json.loads(base64.b64decode(cmd_text[8:]).decode("utf-8"))
                    except Exception as e:
                        ack_notice(cmd_id, f"Upload could not be decoded: {e}")
                        continue
                    dl = _download_from_telegram(payload.get("file_id"), payload.get("name"))
                    if not dl.get("ok"):
                        ack_notice(cmd_id, f"📥 Download failed: {dl.get('error')}")
                        continue
                    saved = dl["path"]
                    cap = (payload.get("caption") or "").strip()
                    sha = _sha256_prefix(saved)
                    mode = (_load_ai_state().get("mode") or "").strip()
                    ui_mode = ""
                    # The Worker is the owner of `mode`. Ask it rather than
                    # guessing: a file uploaded in Shell Mode runs as a command,
                    # in AI Mode it is handed to the model, and picking wrong
                    # would either execute a caption as shell or feed a shell
                    # command to the AI.
                    try:
                        ui_mode = str((api_request("/agent/clientstate", method="GET") or {}).get("mode") or "")
                    except Exception:
                        ui_mode = ""
                    in_ai = ui_mode == "ai"
                    if cap and in_ai:
                        # AI MODE with a caption: the file goes to the model.
                        prompt = (f"The user uploaded `{saved}`. {cap}\n\n"
                                  f"Read/inspect that file and answer.")
                        _prog = TurnProgress(os.environ.get("C2_CHAT_ID") or "",
                                             "🧠 <b>AI Agent reading your file…</b>",
                                             cmd_id=cmd_id)
                        _prog.open()
                        res = _handle_ai_turn(prompt, progress=_prog)
                        _ack_ai(cmd_id, prompt, res)
                        continue
                    if cap and not in_ai:
                        # SHELL MODE with a caption: FILE=... then run it.
                        ack_notice(cmd_id,
                                   f"📥 Saved <code>{saved}</code> ({dl['size']} bytes, "
                                   f"sha256 {sha}…)\n▶️ Running: <code>{_html_escape(cap)}</code>",
                                   kind="html")
                        cmd_text = f'export FILE="{saved}"; {cap}'
                        # fall through to the normal shell execution path below
                    else:
                        # No caption: confirmation card + next-step buttons.
                        ack_notice(cmd_id,
                                   "📥 <b>File saved</b>\n\n"
                                   f"📄 <code>{saved}</code>\n"
                                   f"📦 {dl['size']} bytes\n"
                                   f"🔑 sha256 <code>{sha}…</code>\n\n"
                                   f"<i>Shell: <code>cat \"$FILE\"</code> after "
                                   f"<code>FILE=\"{saved}\"</code>. AI Mode will read it automatically.</i>",
                                   kind="html")
                        continue
                if cmd_text.startswith("file:get:"):
                    target = cmd_text[9:]
                    res = tg_send_file(target, caption=f"📤 <code>{_html_escape(target)}</code>")
                    if res.get("ok"):
                        ack_notice(cmd_id,
                                   f"📤 Sent <code>{_html_escape(target)}</code> "
                                   f"({res.get('size')} bytes) to Telegram.\n"
                                   f"<i>file_id stored in the vault — re-sendable while offline.</i>",
                                   kind="html")
                    else:
                        ack_notice(cmd_id, f"📤 Could not send <code>{_html_escape(target)}</code>:\n"
                                           f"<code>{_html_escape(str(res.get('error'))) }</code>")
                    continue
                if cmd_text.startswith("file:ls:"):
                    target = cmd_text[8:] or WORKSPACE
                    target = os.path.abspath(os.path.expanduser(target))
                    if not os.path.isdir(target):
                        ack_notice(cmd_id, f"📁 Not a directory: <code>{_html_escape(target)}</code>")
                        continue
                    entries = []
                    try:
                        for name in sorted(os.listdir(target))[:40]:
                            full = os.path.join(target, name)
                            try:
                                isdir = os.path.isdir(full)
                                size = 0 if isdir else os.path.getsize(full)
                            except OSError:
                                isdir, size = False, 0
                            if name in _TAR_EXCLUDES and isdir:
                                continue
                            entries.append({"name": name, "dir": isdir,
                                            "size": size, "path": full})
                    except OSError as e:
                        ack_notice(cmd_id, f"📁 Cannot list: {e}")
                        continue
                    try:
                        api_request("/progress", method="POST", data={
                            "file_listing": {"path": target, "entries": entries},
                            "chat_id": os.environ.get("C2_CHAT_ID") or "",
                        })
                    except Exception:
                        pass
                    ack_notice(cmd_id, f"📁 <code>{_html_escape(target)}</code> — {len(entries)} entries",
                               kind="html")
                    continue

                if cmd_text == "sess:list":
                    sessions = sync_sessions_to_worker()
                    active = _load_ai_state().get("session_id") or ""
                    ack_notice(cmd_id,
                               f"🗂 <b>{len(sessions)} session(s)</b>"
                               + (f"\nActive: <code>{active}</code>" if active else ""),
                               kind="html")
                    continue
                if cmd_text.startswith("sess:use:"):
                    sid = cmd_text[9:].strip()
                    st = _load_ai_state()
                    st["session_id"] = sid
                    _save_ai_state(st)
                    ack_notice(cmd_id,
                               f"✅ Switched to <code>{_html_escape(sid)}</code>. "
                               f"Your next prompt continues that conversation.",
                               kind="html")
                    continue
                # ---- PHASE 9.1 Clause 2: temporary sessions ----------------
                if cmd_text == "sess:temp:on":
                    # Arm a Temporary Session: drop the local pointer so the NEXT
                    # turn opens a brand-new opencode session. Nothing on disk is
                    # touched here -- the Worker has already saved the previous id,
                    # and deleting anything now would destroy the conversation the
                    # operator is returning to.
                    _save_ai_state({"session_id": "", "turn_count": 0})
                    ack_notice(cmd_id,
                               "👻 <b>Temporary Session armed.</b>\n"
                               "<i>The next prompt opens a new conversation; it is "
                               "deleted from the node when you exit.</i>",
                               kind="html")
                    continue

                if cmd_text.startswith("sess:temp:purge:"):
                    sid = cmd_text[len("sess:temp:purge:"):].strip()
                    res = _delete_session(sid)
                    if res.get("ok"):
                        # Clear the pointer only if it was the session we were on,
                        # so purging an old temp session cannot drop the live one.
                        st = _load_ai_state()
                        if str(st.get("session_id") or "") == sid:
                            _save_ai_state({"session_id": "", "turn_count": 0})
                        ack_notice(cmd_id,
                                   f"👻 <b>Purged</b> <code>{_html_escape(sid)}</code>"
                                   f" \u2014 deleted from the node's session store.",
                                   kind="html")
                    else:
                        # Reported as a failure, with the reason. A silent success
                        # here would leave the session on disk while the UI claims
                        # zero trace was left behind.
                        ack_notice(cmd_id,
                                   f"👻 <b>Purge FAILED</b> for "
                                   f"<code>{_html_escape(sid)}</code>\n"
                                   f"<code>{_html_escape(str(res.get('error') or res.get('detail') or 'unknown')[:200])}</code>\n"
                                   f"<i>The session is still on the node.</i>",
                                   kind="html")
                    # Re-push so the Worker's receipt is confirmed by absence (or
                    # visibly not confirmed) rather than assumed.
                    try:
                        sync_sessions_to_worker()
                    except Exception:
                        pass
                    continue

                if cmd_text.startswith("sess:export"):
                    sid = cmd_text.split(":", 2)[-1].strip()
                    if sid == "export":
                        sid = ""
                    if not sid:
                        sid = _load_ai_state().get("session_id") or ""
                    if not sid:
                        ack_notice(cmd_id, "📥 No active session to export.")
                        continue
                    ex = export_session_markdown(sid)
                    if not ex.get("ok"):
                        ack_notice(cmd_id, f"📥 Export failed: {ex.get('error')}")
                        continue
                    sent = tg_send_file(ex["path"],
                                        caption=f"📥 <code>{_html_escape(os.path.basename(ex['path']))}</code> — {ex['bytes']} bytes")
                    if sent.get("ok"):
                        ack_notice(cmd_id,
                                   f"📥 Exported <code>{_html_escape(sid)}</code> as Markdown "
                                   f"({ex['bytes']} bytes) — sent to the chat.",
                                   kind="html")
                    else:
                        ack_notice(cmd_id, f"📥 Export built but delivery failed: {sent.get('error')}")
                    continue

                # The Worker prefixes AI-mode prompts with "ai:". A model turn
                # is NOT a shell job: it never touches the PTY, it returns one
                # answer, and it produces exactly one ack (Stage 3A — one Worker
                # request, one D1 cycle, no token streaming).
                if cmd_text.startswith("ai:"):
                    prompt = cmd_text[3:].strip()
                    if not prompt:
                        ack_notice(cmd_id, "AI mode needs a prompt.")
                        continue
                    try:
                        # One anchor for the whole turn. Opened before the model
                        # is invoked so the operator sees activity within ~1s.
                        _prog = TurnProgress(
                            os.environ.get("C2_CHAT_ID") or "",
                            "🧠 <b>AI Agent working…</b>", cmd_id=cmd_id)
                        _prog.open()
                        _ack_ai(cmd_id, prompt, _handle_ai_turn(prompt, progress=_prog))
                    except Exception as e:
                        post_ack({"id": cmd_id, "kind": "ai", "status": "completed",
                                  "command": prompt, "exit_code": 1,
                                  "body": f"The AI turn failed: {e}",
                                  "quota_wall": False, "backends_exhausted": False})
                    continue

                if cmd_text == "/stop":
                    subprocess.run(
                        f"cd {WORKSPACE} && git add -A && git commit -m 'chore: auto-checkpoint' && git push",
                        shell=True,
                    )
                    ack_notice(cmd_id, "Git checkpoint saved. Stopping Codespace...",
                               halt=True)
                    time.sleep(3)
                    continue

                if cmd_text == "/tunnels":
                    ack_notice(cmd_id, get_tunnels())
                    continue

                if cmd_text == "/peek":
                    shell.read_available()
                    _, _, out = shell.extract_status(active_cmd_id) if job_running else (False, None, shell.buf)
                    snap = redact_and_clean(out).strip()[-3500:] or "(Terminal screen is currently empty)"
                    state_str = f"Running $ {active_cmd_text}" if job_running else "Idle"
                    ack_notice(cmd_id, f"{state_str}\n{snap}", kind="peek")
                    continue

                if cmd_text == "/cancel":
                    if job_running:
                        ec, out = shell.cancel(active_cmd_id)
                        dur = (time.time() - job_start_time) * 1000.0
                        post_ack({
                            "id": active_cmd_id, "kind": "cancel", "status": "cancelled",
                            "exit_code": ec, "cwd": get_cwd(),
                            "command": active_cmd_text,
                            "body": redact_and_clean(out) or "(Interrupted)",
                            "duration_ms": int(dur),
                        })
                        job_running = False
                        active_cmd_id = None
                        ack_notice(cmd_id, "Sent Ctrl+C and freed the terminal.")
                    else:
                        ack_notice(cmd_id, "No command is currently running.")
                    continue

                if cmd_text == "/kill":
                    # Kill the whole process group BEFORE resetting the shell, and say
                    # how many processes actually died. The old version reported
                    # "reset cleanly" while every child kept running.
                    killed, alive = ([], [])
                    if job_running or shell.proc:
                        killed, alive = shell.reap_group(active_cmd_id)
                    if job_running and active_cmd_id is not None:
                        post_ack({"id": active_cmd_id, "kind": "cancel", "status": "cancelled",
                                  "exit_code": None, "cwd": get_cwd(),
                                  "command": active_cmd_text,
                                  "body": "Command terminated by /kill.",
                                  "duration_ms": int((time.time() - job_start_time) * 1000)})
                    shell.close()
                    shell.start()
                    job_running = False
                    active_cmd_id = None
                    note = f"💀 Killed {len(killed)} process(es); terminal restarted."
                    if alive:
                        note += f" ⚠️ {len(alive)} survived SIGKILL: {alive[:5]}"
                    ack_notice(cmd_id, note)
                    continue

                if cmd_text.startswith("/key "):
                    key_arg = cmd_text[5:].strip()
                    shell.send_key(key_arg)
                    time.sleep(0.4)
                    shell.read_available()
                    if job_running:
                        done, ec, out = shell.extract_status(active_cmd_id)
                        if done:
                            dur = (time.time() - job_start_time) * 1000.0
                            ack_result(active_cmd_id, ec, get_cwd(), active_cmd_text, out, dur)
                            job_running = False
                            active_cmd_id = None
                            ack_notice(cmd_id, f"Sent {key_arg} (program exited).")
                            continue
                        snap = redact_and_clean(out).strip()[-3000:] or "(Screen updated)"
                    else:
                        snap = redact_and_clean(shell.buf).strip()[-3000:] or "(Screen updated)"
                    ack_notice(cmd_id, f"Sent key: {key_arg}\n{snap}")
                    continue

                # Interactive stdin for a running job
                if job_running:
                    user_in = cmd_text[6:] if cmd_text.startswith("/send ") else cmd_text
                    shell.send_input(user_in)
                    end_wait = time.time() + 0.6
                    finished = False
                    while time.time() < end_wait:
                        time.sleep(0.05)
                        shell.read_available()
                        done, ec, out = shell.extract_status(active_cmd_id)
                        if done:
                            dur = (time.time() - job_start_time) * 1000.0
                            ack_result(active_cmd_id, ec, get_cwd(), active_cmd_text, out, dur)
                            job_running = False
                            active_cmd_id = None
                            finished = True
                            break
                    ack_notice(cmd_id, f"Sent input: {user_in}")
                    continue

                if cmd_text.startswith("/send "):
                    cmd_text = cmd_text[6:]

                shell.start_command(cmd_id, cmd_text)
                job_running = True
                active_cmd_id = cmd_id
                active_cmd_text = cmd_text
                job_start_time = time.time()
                last_output_time = time.time()
                preview_sent_len = -1

                # Tight fast-path: 50 ms resolution so fast commands finish inline
                fast_deadline = time.time() + FASTPATH_BUDGET
                while time.time() < fast_deadline:
                    time.sleep(FASTPATH_STEP)
                    if shell.read_available():
                        last_output_time = time.time()
                    done, ec, out = shell.extract_status(active_cmd_id)
                    if done:
                        dur = (time.time() - job_start_time) * 1000.0
                        ack_result(active_cmd_id, ec, get_cwd(), active_cmd_text, out, dur)
                        job_running = False
                        active_cmd_id = None
                        last_activity = time.time()
                        break

        except Exception as e:
            print(f"Loop error: {e}", flush=True)

        # Adaptive poll interval: snappy while hot, gentle when cold.
        if job_running or (time.time() - last_activity) < HOT_WINDOW:
            time.sleep(FAST_POLL)
        else:
            time.sleep(IDLE_POLL)


if __name__ == "__main__":
    main()
