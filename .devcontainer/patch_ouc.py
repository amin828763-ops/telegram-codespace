"""Phase 7.1 patches for ouc 2.6.5 — applied by .devcontainer/setup-ouc.sh.

TWO PRODUCTION DEFECTS, BOTH FOUND BY THE PHASE 7 ACCEPTANCE RUN:

  DEFECT 1 — a resumed turn loses `--format json`.
    `resume_argv()` builds `run [-s <id>|-c] -m <model> <prompt>` and never
    re-adds `--format json`, so after a quota-wall rotation the resumed child
    prints opencode's human display text instead of NDJSON. Measured
    consequence on this node (opencode 1.19.6 = "legacy" mode, where
    `structured` is False): `run_child()` returns `text=''`, so the turn's
    answer is LOST and the operator gets an empty reply. There is no "third
    turn" in real usage to paper over it -- Turn 2 must deliver.

    Fix: `_managed_native_loop` remembers whether `--format json` was requested
    and re-appends it to every resumed argv. It is deliberately NOT baked into
    `resume_argv()`: that function is shared with the interactive `resume`
    command, where NDJSON would be the wrong output format.

  DEFECT 2 — `OUC_BACKEND_MODE` does not persist under `ouc supervise`.
    Root cause: **ouc.py never reads /opt/opencode-unlimited/ouc.env at all**
    (grep for "ouc.env" across the tree: zero hits). `codespace_daemon.py`'s
    `_set_ouc_env()` therefore wrote a file nothing consumed; only a manual
    `env OUC_BACKEND_MODE=... ouc supervise` had any effect, and that was lost
    on the next supervisor restart. `Config.backend_mode` also prefers
    os.environ over disk, so even the state.json value was shadowed.

    Fix: `Config.__init__` loads the env file (explicit environment still wins,
    so the existing `env VAR=... ouc start` workflows keep working), the
    supervisor persists the mode to state.json on start, and `_net_switch`
    restarts the supervisor so the new mode takes effect immediately.
"""

import io
import os
import re

# Overridable so setup-ouc.sh can point this at a non-default OUC_DIR without
# editing the patcher (the installer's clone target is itself configurable).
P = os.environ.get("OUC_PY") or "/opt/opencode-unlimited/ouc.py"


def read():
    with io.open(P, encoding="utf-8") as f:
        return f.read()


def write(text):
    tmp = P + ".p71.tmp"
    with io.open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
    os.chmod(tmp, 0o755)
    os.replace(tmp, P)


# ---------------------------------------------------------------------------
# PATCH 1: preserve --format json across resumes
# ---------------------------------------------------------------------------
OLD1 = """    env = opencode_env(cfg, cwd)
    original_argv = list(argv)
    started = time.monotonic()"""
NEW1 = """    env = opencode_env(cfg, cwd)
    original_argv = list(argv)
    # Phase 7.1: remember whether structured output was asked for. `resume_argv`
    # cannot know (it is shared with the interactive `resume` command), so the
    # loop re-applies it. Without this the resumed child emits display text, the
    # NDJSON parser finds no `text` event, and the operator gets an EMPTY reply
    # for a turn that actually succeeded.
    _fmt = [argv[i + 1] if i + 1 < len(argv) else ''
            for i, a in enumerate(argv) if a == '--format']
    _fmt += [a.split('=', 1)[1] for a in argv if a.startswith('--format=')]
    structured_format = 'json' if 'json' in _fmt else ''
    started = time.monotonic()"""

OLD2 = """        argv = (resume_argv(cfg, session=session, model=model, exact=(cls == 'network'))
                if session else list(original_argv))"""
NEW2 = """        argv = (resume_argv(cfg, session=session, model=model, exact=(cls == 'network'))
                if session else list(original_argv))
        # Phase 7.1: keep structured output on the retry.
        if structured_format:
            _have = (structured_format in argv or
                     ('--format=' + structured_format) in argv)
            if not _have:
                argv = list(argv) + ['--format', structured_format]"""


# ---------------------------------------------------------------------------
# PATCH 2: make OUC_BACKEND_MODE / OUC_PSIPHON_REGIONS actually persist
# ---------------------------------------------------------------------------
# Inserted immediately before the Config class so it can be called from
# Config.__init__. Kept as module-level functions (not a class method) so the
# patch stays a pure insertion and cannot reflow existing code.
OLD3 = """class Config:"""
NEW3 = '''OUC_ENV_FILE = os.environ.get("OUC_ENV_FILE",
                             "/opt/opencode-unlimited/ouc.env")


def load_ouc_env_file(path: str | None = None) -> dict:
    """Read KEY=value pairs from ouc's env file.

    Phase 7.1: ouc.py had NO loader for this file, so every
    `_set_ouc_env("OUC_BACKEND_MODE", ...)` written by the daemon was dead
    weight -- the supervisor kept its startup value forever and `ouc status`
    reported WARP no matter what the operator selected.

    Explicit environment wins, so `env VAR=... ouc start` and systemd unit
    overrides keep working. The file is the durable layer underneath.
    """
    path = path or OUC_ENV_FILE
    out = {}
    try:
        with open(path, "r", encoding="utf-8") as fh:
            for raw in fh:
                line = raw.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, _, value = line.partition("=")
                key = key.strip()
                value = value.strip().strip('"').strip("'")
                if key and not os.environ.get(key):
                    out[key] = value
    except OSError:
        return {}
    return out


class Config:'''


OLD4 = """        self.backend_mode = (os.environ.get("OUC_BACKEND_MODE")
                             or disk.get("backend_mode") or "auto").lower()"""
NEW4 = """        # Phase 7.1: load the env file ONCE, before anything reads it.
        # (An earlier revision of this patch referenced _envfile before
        # assigning it, which raised NameError at Config() -- caught by the
        # very first `ouc` invocation.)
        _envfile = load_ouc_env_file()
        # Phase 7.1: a dedicated session for the health probe, so verification
        # never continues (and never pollutes) the operator's conversation.
        if not hasattr(self, "probe_session"):
            # Phase 7.1 health-probe isolation. `opencode run -s <id>` on
            # opencode 1.19.6 CANNOT create a session -- a fabricated id fails
            # with "Error: Session not found" (measured). And a sessionless probe
            # `run` CREATES a session, which both pollutes the operator's history
            # and makes it "most recent", so ouc's post-wall `-c` resume
            # continues the probe's empty session instead of the operator's --
            # exactly the "No code was written." failure seen live.
            #
            # So isolate the probe by DATA DIRECTORY: it runs against a private
            # XDG_DATA_HOME. Its sessions live in their own store, can never
            # become "most recent" for anyone else, and the operator's `-c`
            # keeps pointing at the operator's conversation. Nothing needs
            # cleaning up afterwards, and no session has to pre-exist.
            self.probe_data_home = (
                os.environ.get("OUC_PROBE_DATA_HOME")
                or _envfile.get("OUC_PROBE_DATA_HOME")
                or os.path.join(os.path.expanduser("~"), ".local", "share",
                                "opencode-probe"))
        # Phase 7.1: os.environ > env file > disk. The env file is what the
        # Telegram `net:mode:*` handler writes, and nothing read it before.
        self.backend_mode = (os.environ.get("OUC_BACKEND_MODE")
                             or _envfile.get("OUC_BACKEND_MODE")
                             or disk.get("backend_mode") or "auto").lower()"""

OLD6 = """    if args.foreground or cfg.mode == "systemd":
        Supervisor(cfg, Log(cfg.supervisor_log, echo=True)).run_forever()
        return 0"""
NEW6 = """    # Phase 7.1: publish the mode this supervisor actually loaded, so
    # `ouc status` and the Telegram `net:` card reflect reality instead of
    # whatever state.json happened to hold from a previous incarnation.
    try:
        State(cfg).update(backend_mode=cfg.backend_mode,
                          psiphon_regions=list(cfg.psiphon_regions or []))
    except Exception:
        pass
    if args.foreground or cfg.mode == "systemd":
        Supervisor(cfg, Log(cfg.supervisor_log, echo=True)).run_forever()
        return 0"""


OLDQ0 = "        argv = (resume_argv(cfg, session=session, model=model, exact=(cls == 'network'))\n                if session else list(original_argv))\n        # Phase 7.1: keep structured output on the retry."
NEWQ0 = '        # Phase 7.1: replay the operator\'s own prompt after a QUOTA wall. A\n        # wall fails before generation, so ouc\'s generic "continue" prompt makes\n        # the model reply "nothing to continue" (measured live). The generic\n        # prompt is still right for a \'network\' failure, where output can be\n        # genuinely truncated mid-stream.\n        #\n        # `exact=bool(session)` pins the id that actually failed. Without it\n        # resume_argv emits `-c` ("whatever is most recent"), so a resume could\n        # silently continue an unrelated conversation -- measured: a walled turn\n        # continued a NEW session the health probe had just created and answered\n        # "No code was written." instead of recalling the code.\n        _qprompt = _prompt_from_argv(original_argv) if cls == \'quota\' else \'\'\n        argv = (resume_argv(cfg, session=session, model=model,\n                            exact=bool(session), prompt=_qprompt)\n                if session else list(original_argv))\n        # Phase 7.1: keep structured output on the retry.'


OLDQ1 = 'def _managed_native_loop(cfg: Config, log: Log, state: State, follower: LogFollower,'
NEWQ1 = 'def _prompt_from_argv(argv):\n    """The trailing positional prompt of a `run` argv ("" when there is none).\n\n    A quota wall fails before generation starts, so nothing was produced. The\n    generic "continue from where you stopped" prompt therefore makes the model\n    answer "nothing to continue" -- measured live. Replaying the operator\'s own\n    question is the correct resume.\n    """\n    valued = {"-m", "--model", "-s", "--session", "--format", "--agent",\n              "--cwd", "--dir", "--config", "--log-level", "--title"}\n    for i in range(len(argv) - 1, -1, -1):\n        a = argv[i]\n        if a.startswith("-"):\n            continue\n        if i > 0 and argv[i - 1] in valued:\n            continue\n        return a\n    return ""\n\n\ndef _managed_native_loop(cfg: Config, log: Log, state: State, follower: LogFollower,'


OLDP = "    argv = opencode_run_argv(cfg, ['-m', selected_model, VERIFY_PROMPT])"
NEWP = "    argv = opencode_run_argv(\n        cfg, _probe_argv(cfg, selected_model, VERIFY_PROMPT)\n        + ['-m', selected_model, VERIFY_PROMPT])"
_PROBE_HELPER = '''def _probe_isolation(cfg, env):
    """Point the health probe at its own opencode data store.

    `opencode run -s <id>` cannot create a session (it fails "Session not
    found"), and a sessionless `run` CREATES one. In the second case the probe
    becomes the most-recent session, so ouc\'s post-wall `-c` resume continues
    the probe\'s empty conversation instead of the operator\'s -- measured live
    as a turn answering "No code was written." Giving the probe a private data
    directory removes the collision at the source: its sessions are stored
    somewhere nothing else reads, so `-c` can only ever mean the operator\'s.
    """
    home = getattr(cfg, "probe_data_home", "")
    if not home:
        return env
    try:
        os.makedirs(home, exist_ok=True)
    except OSError:
        return env
    env["XDG_DATA_HOME"] = home
    return env


def _probe_argv(cfg, model, prompt):
    """Health-probe argv. Session isolation is handled by _probe_isolation()."""
    return []


'''


# ---------------------------------------------------------------------------
# PHASE 9: keep the reasoning-display flags on ouc's post-wall resume
# ---------------------------------------------------------------------------
# Applied INDEPENDENTLY of the Phase 7.1 steps below, because a node patched in
# an earlier phase short-circuits main() with "already patched" and would
# otherwise never receive this one.
#
# Measured live on opencode 1.19.6 (docs/PHASE9_STREAM_AND_THOUGHTS.md §1.8):
# `--thinking` is what makes the child PRINT `reasoning` parts at all. Without it
# the same model on the same prompt emits zero reasoning events — it still
# reasons, and the on-disk store still records it, but stdout carries nothing.
# `resume_argv()` rebuilds argv from scratch, so a post-rotation resume drops the
# flag exactly the way it once dropped `--format json` (the Phase 7.1 empty-reply
# bug). Losing it means every recovered turn silently loses its 💭 bubbles.
P9_OLD_CAPTURE = "    structured_format = 'json' if 'json' in _fmt else ''\n"
P9_NEW_CAPTURE = P9_OLD_CAPTURE + """    # Phase 9: capture the reasoning-display flags for the same reason.
    structured_thinking = ('--thinking' in argv) or any(
        a.startswith('--thinking=') for a in argv)
    _var = [argv[i + 1] if i + 1 < len(argv) else ''
            for i, a in enumerate(argv) if a == '--variant']
    _var += [a.split('=', 1)[1] for a in argv if a.startswith('--variant=')]
    structured_variant = _var[0] if _var else ''
"""

P9_OLD_RESUME = """            if not _have:
                argv = list(argv) + ['--format', structured_format]
"""
P9_NEW_RESUME = P9_OLD_RESUME + """        # Phase 9: keep the reasoning-display flags on the retry.
        if structured_thinking and '--thinking' not in argv:
            argv = list(argv) + ['--thinking']
        if (structured_variant and '--variant' not in argv
                and ('--variant=' + structured_variant) not in argv):
            argv = list(argv) + ['--variant', structured_variant]
"""


def phase9(src):
    """Return (src, applied_labels). Idempotent: the marker is the guard."""
    if "Phase 9" in src:
        return src, []
    applied = []
    for old, new, label in ((P9_OLD_CAPTURE, P9_NEW_CAPTURE, "thinking-flag-tracking"),
                            (P9_OLD_RESUME, P9_NEW_RESUME, "thinking-flag-on-resume")):
        if src.count(old) != 1:
            print(f"FAIL {label}: expected exactly 1 match, found {src.count(old)}")
            return src, None
        src = src.replace(old, new)
        applied.append(label)
    return src, applied


def main():
    src = read()
    if "Phase 7.1" in src:
        src, p9 = phase9(src)
        if p9 is None:
            return 1
        if p9:
            write(src)
            print("already patched (Phase 7.1); phase 9 added: " + ", ".join(p9))
        else:
            print("already patched")
        return 0
    applied = []

    for old, new, label in (
        (OLD1, NEW1, "format-json-tracking"),
        (OLD2, NEW2, "format-json-on-resume"),
        (OLD3, NEW3, "env-file-loader"),
        (OLD4, NEW4, "backend-mode-envfile-and-probe-session"),
        (OLD6, NEW6, "supervisor-persists-mode"),
        (OLDQ0, NEWQ0, "quota-resume-keeps-prompt"),
        (OLDQ1, NEWQ1, "prompt-extractor"),
        (OLDP, NEWP, "probe-isolated-session"),
        ("    env = opencode_env(cfg, cwd)\n"
         "    demoted = _demote(cfg)",
         "    env = _probe_isolation(cfg, opencode_env(cfg, cwd))\n"
         "    demoted = _demote(cfg)",
         "probe-private-data-dir"),
        ("def opencode_run_argv(cfg: Config, args: list, *, auto: bool = False) -> list:",
         _PROBE_HELPER + "def opencode_run_argv(cfg: Config, args: list, *, auto: bool = False) -> list:",
         "probe-helper"),
    ):
        if src.count(old) != 1:
            print(f"FAIL {label}: expected exactly 1 match, found {src.count(old)}")
            return 1
        src = src.replace(old, new)
        applied.append(label)

    # psiphon_regions must honour the env file too: the region picker writes
    # OUC_PSIPHON_REGIONS there, and without this the supervisor keeps using
    # whatever list it started with.
    old_regions = """            (os.environ.get("OUC_PSIPHON_REGIONS")
             or disk.get("psiphon_regions") or PSIPHON_REGIONS_DEFAULT).split(",")"""
    new_regions = """            (os.environ.get("OUC_PSIPHON_REGIONS")
             or _envfile.get("OUC_PSIPHON_REGIONS")
             or disk.get("psiphon_regions") or PSIPHON_REGIONS_DEFAULT).split(",")"""
    if src.count(old_regions) == 1:
        src = src.replace(old_regions, new_regions, 1)
        applied.append("psiphon-regions-envfile")
    elif "_envfile.get(\"OUC_PSIPHON_REGIONS\")" not in src:
        print("FAIL psiphon-regions: pattern not found")
        return 1

    # Phase 9 rides on top of the Phase 7.1 patches, in the same run.
    src, p9 = phase9(src)
    if p9 is None:
        return 1
    applied += p9

    write(src)
    print("patched: " + ", ".join(applied))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
