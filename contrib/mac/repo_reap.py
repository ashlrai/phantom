#!/usr/bin/env python3
"""REPO-REAP-1: standing reaper for duplicates of repo content (the codebase is the source of truth).

Targets, every one of them found only under explicit allowlisted roots (no scan of / or $HOME):
  worktrees  linked worktrees whose branch is merged into origin's default branch, or stale
  clones     duplicate clones of a repo whose canonical clone is configured (the canonical one is kept)
  build      git-ignored, untracked dist/build/out/target/coverage directories in quiet repos
  caches     entries older than cache_days under allowlisted tool cache roots
  logs       log files whose exact bytes already exist as a blob in a canonical repo

DRY-RUN IS THE DEFAULT. Deletion needs config "live_enabled": true AND --apply; either one missing means plan only.

Safety rules (each one is code, each one has a test in tests/test_repo_reap.py):
  * Unpushed commits go out through the fork-only publish.sh first. A failed or unconfirmed publish holds the
    target; it is never deleted. Stashes live in the repository, so a clone that owns stashes is held, and a
    worktree removal never touches them.
  * Never touched: Desktop/dhs, Desktop/rde-other, Docker data, personal data (Desktop, Documents, Downloads,
    Pictures, Movies, Music), Messages DBs, the keychain, and any .codex* path.
  * git runs through an allowlist: no push, fetch, tag, reset, checkout, branch, update-ref, gc or --force, so no
    history rewrite, no tag deletion and no touching master. Worktrees on master or main are held.
  * The module never signals a process and never calls launchctl, so no kill (pid 86509 included), bootout or disable.
  * DISKGUARD100G is untouched: the reaper only reports free space against the 100 GB floor dispatchd enforces.
  * Box roots are config driven and EMPTY by default. Masbot is cleaning the box: coordinate before adding any.

    python3 repo_reap.py run [--config repo-reap.json] [--apply] [--json] [--state DIR]
"""
import argparse
import fcntl
import fnmatch
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time

DISKGUARD_FLOOR_GB = 100.0
BUILD_NAMES = ("dist", "build", "out", "target", "coverage")
SKIP_DIRS = {"node_modules", ".git"}
DEFAULT_BRANCHES = {"master", "main"}
PROTECTED_TOP = {"desktop", "documents", "downloads", "pictures", "movies", "music"}
PROTECTED_LIBRARY = {"messages", "keychains", "mail", "containers", "group containers", "application support",
                     "safari", "calendars", "cookies"}
PROTECTED_NAMES = {"dhs", "rde-other", "docker", "com.docker.docker", ".docker", ".ssh", ".gnupg"}
CACHE_PROCS = {"bun", "npm", "pnpm", "yarn", "cargo", "rustc", "sccache", "pip", "pip3"}
MARKERS = (".dispatched", ".reaping", ".batched", ".publishing")
JOB = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
GIT_READ = {"rev-parse", "status", "log", "rev-list", "merge-base", "for-each-ref", "config", "check-ignore",
            "ls-files", "cat-file", "symbolic-ref", "worktree", "stash"}
GIT_BAD_FLAGS = {"--force", "-f", "-ff", "--hard", "--delete", "-D", "--force-with-lease"}


class Forbidden(Exception):
    """A git call or path outside the rules; raised before anything runs."""


class Hold(Exception):
    """Missing evidence is never permission to delete."""


def default_config(home, platform=None):
    home = Path(home)
    cfg = {"live_enabled": False, "runs_dir": "", "publish_cmd": "", "worktree_roots": [], "clone_roots": [],
           "canonical": {}, "cache_roots": [], "log_roots": [], "stale_days": 3, "quiet_minutes": 20,
           "cache_days": 14, "log_days": 1, "max_actions": 50,
           "log_globs": ["*.log", "*.publish", "*.notes.md", "*.body.md"],
           "note": "box roots stay empty by default; Masbot is cleaning the box, coordinate before adding any"}
    if (platform or sys.platform) == "darwin":
        p = home / "Projects" / "ashlrai"
        cfg.update(runs_dir=str(home / ".ashlr-runs"), publish_cmd=str(home / ".ashlr-runs/bin/publish.sh"),
                   worktree_roots=[str(p / "wt")], clone_roots=[str(p)],
                   canonical={n: str(p / n) for n in ("phantom", "phantom-secrets", "ashlr-plugin", "locus",
                                                      "lexicon", "ashlr-md", "ashlr-stack")},
                   cache_roots=[str(home / s) for s in (".bun/install/cache", ".npm/_cacache", ".cargo/registry/cache",
                                                        ".cargo/registry/src", ".cache/sccache")],
                   log_roots=[str(home / ".ashlr-runs/logs")])
    return cfg


def load_config(path, home, platform=None):
    cfg = default_config(home, platform)
    if path:
        with open(path) as f:
            user = json.load(f)
        if not isinstance(user, dict):
            raise ValueError("config must be an object")
        cfg.update({k: v for k, v in user.items() if k in cfg})
    return cfg


def protected(path, home):
    """True for anything this module must never touch, however it was reached."""
    p = Path(os.path.abspath(path))
    parts = [x.lower() for x in p.parts[1:]]
    if any(x.startswith(".codex") or x in PROTECTED_NAMES for x in parts):
        return True
    if p.name.lower().startswith("chat.db") or p.name.lower().endswith((".keychain", ".keychain-db")):
        return True
    try:
        rel = [x.lower() for x in p.relative_to(os.path.abspath(home)).parts]
    except ValueError:
        return False
    return bool(rel) and (rel[0] in PROTECTED_TOP or (rel[0] == "library" and len(rel) > 1 and rel[1] in PROTECTED_LIBRARY))


def valid_root(path, home):
    """Reason string when a configured root is unusable, else None."""
    p = Path(os.path.abspath(path))
    h = Path(os.path.abspath(home))
    if not str(path).startswith("/") or len(p.parts) < 2 or p == h or p in h.parents:
        return "too-broad"
    if protected(p, home):
        return "protected"
    if not p.is_dir() or p.is_symlink() or os.path.realpath(p) != str(p):
        return "missing-or-symlink"
    return None


def git(repo, *args, timeout=30, stdin=None):
    sub = args[0] if args else ""
    if sub not in GIT_READ:
        raise Forbidden("git " + sub)
    if sub == "worktree" and args[1:2] not in (("list",), ("remove",), ("prune",)):
        raise Forbidden("git worktree " + args[1])
    if sub == "stash" and args[1:2] != ("list",):
        raise Forbidden("git stash")
    if sub == "config" and args[1:2] not in (("--get",), ("--get-all",)):
        raise Forbidden("git config")
    if any(a in GIT_BAD_FLAGS for a in args):
        raise Forbidden("git flag")
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_TERMINAL_PROMPT="0", GIT_OPTIONAL_LOCKS="0", GIT_CONFIG_NOSYSTEM="1")
    try:
        return subprocess.run(["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
                               "-C", str(repo), *args], capture_output=True, text=True, timeout=timeout,
                              env=env, input=stdin, stdin=None if stdin is not None else subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError) as e:
        return subprocess.CompletedProcess(args, 1, "", type(e).__name__)


def out(repo, *args, **kw):
    r = git(repo, *args, **kw)
    if r.returncode:
        raise Hold("git-" + args[0] + "-failed")
    return r.stdout.strip()


def cwd_inventory():
    """Directories that live processes sit in. Any gap raises Hold so nothing is reaped blind."""
    paths = []
    if sys.platform == "darwin":
        r = subprocess.run(["lsof", "-nP", "-a", "-d", "cwd", "-F0pn"], capture_output=True, timeout=30)
        if r.returncode or not r.stdout:
            raise Hold("cwd-inventory-unavailable")
        for field in r.stdout.split(b"\0"):
            field = field.lstrip(b"\n")
            if field.startswith(b"n"):
                paths.append(os.path.realpath(os.fsdecode(field[1:])))
        return paths
    for d in Path("/proc").iterdir():
        if d.name.isdigit():
            try:
                paths.append(os.readlink(d / "cwd"))
            except OSError:
                pass   # exited, or another user's process
    if not paths:
        raise Hold("cwd-inventory-unavailable")
    return paths


def busy(path, cwds):
    p = os.path.realpath(path)
    return any(c == p or c.startswith(p + os.sep) for c in cwds)


def running_tools():
    r = subprocess.run(["ps", "-axo", "comm="], capture_output=True, text=True, timeout=20)
    if r.returncode or not r.stdout:
        raise Hold("process-list-unavailable")
    return {os.path.basename(x.strip()) for x in r.stdout.splitlines()} & CACHE_PROCS


def newest_mtime(path):
    """mtime of the entry and, for a directory, its direct children (a quiet check, not a tree walk)."""
    m = os.lstat(path).st_mtime
    if os.path.isdir(path) and not os.path.islink(path):
        try:
            for e in os.scandir(path):
                m = max(m, e.stat(follow_symlinks=False).st_mtime)
        except OSError:
            return time.time()
    return m


def du(path):
    try:
        r = subprocess.run(["du", "-sk", str(path)], capture_output=True, text=True, timeout=60)
        return int(r.stdout.split()[0]) * 1024 if not r.returncode else None
    except (OSError, ValueError, IndexError, subprocess.SubprocessError):
        return None


def repo_key(repo):
    url = git(repo, "config", "--get", "remote.origin.url").stdout.strip().lower()
    m = re.search(r"github\.com[:/]+([^/]+/[^/]+?)(?:\.git)?/?$", url)
    return m.group(1) if m else None


def default_ref(repo):
    for b in ("master", "main"):
        if git(repo, "rev-parse", "--verify", "-q", "refs/remotes/origin/" + b).returncode == 0:
            return "origin/" + b
    return None


def unpushed(repo, scope):
    return int(out(repo, "rev-list", "--count", *scope, "--not", "--remotes"))


class Reaper:
    def __init__(self, cfg, home, apply=False, run=subprocess.run, now=None):
        self.cfg, self.home = cfg, str(home)
        self.live = bool(apply and cfg.get("live_enabled") is True)
        self.run, self.now = run, now or time.time()
        self.actions, self.rejected, self.removed_repos = [], [], set()
        self.roots = {}
        for kind in ("worktree_roots", "clone_roots", "cache_roots", "log_roots"):
            self.roots[kind] = []
            for r in cfg.get(kind) or []:
                why = valid_root(r, home)
                if why:
                    self.rejected.append({"root": str(r), "reason": why})
                else:
                    self.roots[kind].append(Path(r))
        self.canonical = {}
        for k, v in (cfg.get("canonical") or {}).items():
            why = valid_root(v, home)
            if why or not (Path(v) / ".git").is_dir():
                self.rejected.append({"root": str(v), "reason": why or "no-git-dir"})
            else:
                self.canonical[k] = Path(v)
        self.canon_real = {os.path.realpath(p) for p in self.canonical.values()}
        try:
            self.cwds, self.cwd_err = cwd_inventory(), None
        except Hold as e:
            self.cwds, self.cwd_err = [], str(e)
        self.claims = self.claimed_names()

    # ---- bookkeeping
    def record(self, kind, path, action, reason="", **extra):
        self.actions.append({"kind": kind, "path": str(path), "action": action, "reason": reason, **extra})

    def budget_left(self):
        return sum(a["action"] in ("reaped", "would-reap") for a in self.actions) < int(self.cfg.get("max_actions", 50))

    def claimed_names(self):
        runs = self.cfg.get("runs_dir")
        names = set()
        if not runs:
            return names
        try:
            names |= set((Path(runs) / "queue/keep.txt").read_text().split())
        except OSError:
            pass
        try:
            for e in os.scandir(Path(runs) / "queue/run"):
                if e.name.endswith(MARKERS):
                    names.add(e.name.rsplit(".", 1)[0])
        except OSError:
            pass
        return names

    def guard(self, path):
        """The last check before anything is removed: the path is allowlisted, unlinked and unprotected."""
        if protected(path, self.home) or os.path.islink(path):
            raise Forbidden("protected-or-symlink " + str(path))
        rp = os.path.realpath(path)
        if rp in self.canon_real or any(rp == str(r) for k in self.roots.values() for r in k):
            raise Forbidden("root-or-canonical " + str(path))
        allowed = [r for k in self.roots.values() for r in k] + list(self.canonical.values())
        if not any(rp == str(r) or rp.startswith(str(r) + os.sep) for r in allowed):
            raise Forbidden("outside-allowlisted-roots " + str(path))

    def gone(self, path, delete):
        self.guard(path)
        if self.live:
            delete()
            return "reaped"
        return "would-reap"

    # ---- publish (fork-only publish.sh; failure holds the target)
    def publish(self, repo, wt, n_commits):
        if not self.live:
            return "would-push %d commits" % n_commits
        cmd, runs = self.cfg.get("publish_cmd"), self.cfg.get("runs_dir")
        if not cmd or not runs or not os.access(cmd, os.X_OK):
            raise Hold("publisher-unavailable")
        key, ref = repo_key(wt), default_ref(wt)
        name = (key or "").split("/")[-1]
        if not key or not ref or not name or not key.startswith("ashlrai/"):
            raise Hold("publish-identity-unknown")
        base = out(wt, "rev-parse", ref)
        job = "REAP-" + hashlib.sha256(os.path.realpath(wt).encode()).hexdigest()[:12]
        files = [Path(runs) / (job + ".base"), Path(runs) / "queue/run" / (job + ".line"),
                 Path(runs) / (job + ".notes.md")]
        try:
            files[1].parent.mkdir(parents=True, exist_ok=True)
            files[0].write_text("%s reap-%s %s work\n" % (base, job[5:], wt))
            files[1].write_text("%s\t%s\treap\twork\n" % (job, name))
            files[2].write_text("Unpushed work preserved by REPO-REAP-1 before its worktree is reaped.\n")
            r = self.run([cmd, job], capture_output=True, text=True, timeout=600, stdin=subprocess.DEVNULL)
            try:
                last = [x for x in (Path(runs) / (job + ".publish")).read_text().splitlines() if x.startswith("RESULT ")]
            except OSError:
                last = []
        except (OSError, subprocess.SubprocessError):
            raise Hold("publish-failed") from None
        finally:
            for f in files:
                f.unlink(missing_ok=True)
        if r.returncode or not last or not last[-1].startswith(("RESULT PR", "RESULT EMPTY")):
            raise Hold("publish-failed")
        return last[-1][:60]

    # ---- worktrees
    def plan_worktrees(self):
        for root in self.roots["worktree_roots"]:
            for e in sorted(os.scandir(root), key=lambda x: x.name):
                if not self.budget_left():
                    return
                if e.is_symlink() or not e.is_dir(follow_symlinks=False) or not os.path.isfile(os.path.join(e.path, ".git")):
                    continue
                try:
                    self.one_worktree(e.path, e.name)
                except Hold as h:
                    self.record("worktree", e.path, "hold", str(h))
                except Forbidden as f:
                    self.record("worktree", e.path, "refused", str(f))

    def one_worktree(self, path, name):
        self.guard(path)
        if self.cwd_err or busy(path, self.cwds):
            raise Hold(self.cwd_err or "process-cwd-inside")
        if name in self.claims:
            raise Hold("claimed")
        common = Path(out(path, "rev-parse", "--path-format=absolute", "--git-common-dir"))
        if common.name != ".git":
            raise Hold("unusual-common-dir")
        branch = git(path, "symbolic-ref", "-q", "--short", "HEAD").stdout.strip()
        if branch in DEFAULT_BRANCHES:
            raise Hold("default-branch")
        if out(path, "status", "--porcelain=v1", "-uall"):
            raise Hold("dirty")
        ref = default_ref(path)
        merged = bool(ref) and git(path, "merge-base", "--is-ancestor", "HEAD", ref).returncode == 0
        gitdir = Path(out(path, "rev-parse", "--path-format=absolute", "--git-dir"))
        age_days = (self.now - max(os.stat(gitdir / "HEAD").st_mtime, os.path.getmtime(gitdir / "index")
                                   if (gitdir / "index").exists() else 0)) / 86400
        if age_days * 1440 < float(self.cfg.get("quiet_minutes", 20)) or (not merged and age_days < float(self.cfg.get("stale_days", 3))):
            raise Hold("active")   # a fresh worktree sits at the base commit, which is trivially merged
        n = unpushed(path, ["HEAD"])
        pushed = self.publish(common.parent, path, n) if n else None
        size = du(path)
        repo = common.parent

        def delete():
            r = git(repo, "worktree", "remove", path)   # never --force: git itself refuses dirty or locked trees
            if r.returncode:
                raise Hold("remove-refused")
            self.removed_repos.add(str(repo))
        stashes = len(out(path, "stash", "list").splitlines())
        self.record("worktree", path, self.gone(path, delete), "merged" if merged else "stale",
                    bytes=size, unpushed=n, publish=pushed, stashes_kept_in_repo=stashes)

    # ---- clones
    def plan_clones(self):
        seen = set()
        for root in self.roots["clone_roots"]:
            for e in sorted(os.scandir(root), key=lambda x: x.name):
                if not self.budget_left():
                    return
                real = os.path.realpath(e.path)
                if e.is_symlink() or real in self.canon_real or real in seen or not os.path.isdir(os.path.join(e.path, ".git")):
                    continue
                seen.add(real)
                try:
                    self.one_clone(e.path)
                except Hold as h:
                    self.record("clone", e.path, "hold", str(h))
                except Forbidden as f:
                    self.record("clone", e.path, "refused", str(f))

    def one_clone(self, path):
        self.guard(path)
        key = repo_key(path)
        canon = next((p for k, p in self.canonical.items() if k.lower() == (key or "").lower()
                      or k.lower() == (key or "").split("/")[-1]), None)
        if not key or canon is None or repo_key(canon) != key:
            raise Hold("no-canonical")
        if self.cwd_err or busy(path, self.cwds):
            raise Hold(self.cwd_err or "process-cwd-inside")
        if len(out(path, "worktree", "list", "--porcelain").split("\n\n")) > 1:
            raise Hold("has-worktrees")
        if out(path, "status", "--porcelain=v1", "-uall"):
            raise Hold("dirty")
        if out(path, "stash", "list"):
            raise Hold("stash-unpublished")   # publish.sh has no stash input; the stash would die with the clone
        if out(path, "for-each-ref", "refs/tags") and out(path, "rev-list", "--tags", "--not", "--remotes"):
            raise Hold("local-only-tags")
        n = unpushed(path, ["--branches", "HEAD"])
        if n and int(out(path, "rev-list", "--count", "--branches", "--not", "--remotes", "HEAD")):
            raise Hold("other-branches-unpublished")   # publish.sh snapshots only the checked-out tree
        pushed = self.publish(path, path, n) if n else None
        size = du(path)
        self.record("clone", path, self.gone(path, lambda: shutil.rmtree(path)), "duplicate-of " + str(canon),
                    bytes=size, unpushed=n, publish=pushed)

    # ---- build outputs
    def repo_dirs(self):
        for root in self.roots["worktree_roots"] + self.roots["clone_roots"]:
            for e in sorted(os.scandir(root), key=lambda x: x.name):
                if not e.is_symlink() and os.path.exists(os.path.join(e.path, ".git")):
                    yield e.path
        for p in self.canonical.values():
            yield str(p)

    def plan_build(self):
        gone = {a["path"] for a in self.actions if a["action"] in ("reaped", "would-reap") and a["kind"] != "build"}
        done = set()
        for repo in self.repo_dirs():
            if repo in gone or repo in done or any(repo.startswith(g + os.sep) for g in gone):
                continue
            done.add(repo)
            for d in self.find_build(repo, repo, 0):
                if not self.budget_left():
                    return
                try:
                    self.one_build(repo, d)
                except Hold as h:
                    self.record("build", d, "hold", str(h))
                except Forbidden as f:
                    self.record("build", d, "refused", str(f))

    def find_build(self, repo, d, depth):
        try:
            entries = sorted(os.scandir(d), key=lambda x: x.name)
        except OSError:
            return
        for e in entries:
            if e.is_symlink() or not e.is_dir(follow_symlinks=False) or e.name in SKIP_DIRS or protected(e.path, self.home):
                continue
            if e.name in BUILD_NAMES:
                yield e.path
            elif depth < 2:
                yield from self.find_build(repo, e.path, depth + 1)

    def one_build(self, repo, d):
        self.guard(d)
        rel = os.path.relpath(d, repo)
        if self.cwd_err or busy(d, self.cwds) or busy(repo, self.cwds):
            raise Hold(self.cwd_err or "process-cwd-inside")
        if os.path.basename(repo) in self.claims:
            raise Hold("claimed")
        if git(repo, "check-ignore", "-q", rel).returncode != 0 or out(repo, "ls-files", "--", rel):
            raise Hold("tracked-or-not-ignored")
        if self.now - newest_mtime(d) < float(self.cfg.get("quiet_minutes", 20)) * 60:
            raise Hold("active")
        size = du(d)
        self.record("build", d, self.gone(d, lambda: shutil.rmtree(d)), "ignored-build-output", bytes=size)

    # ---- tool caches
    def plan_caches(self):
        if not self.roots["cache_roots"]:
            return
        try:
            tools = running_tools()
        except Hold as h:
            tools = {str(h)}
        for root in self.roots["cache_roots"]:
            if tools:
                self.record("cache", root, "hold", "tool-running " + ",".join(sorted(tools)))
                continue
            for e in sorted(os.scandir(root), key=lambda x: x.name):
                if not self.budget_left():
                    return
                try:
                    if e.is_symlink() or protected(e.path, self.home):
                        raise Hold("symlink-or-protected")
                    if self.now - newest_mtime(e.path) < float(self.cfg.get("cache_days", 14)) * 86400:
                        continue
                    size = du(e.path)
                    action = self.gone(e.path, lambda p=e.path: shutil.rmtree(p) if os.path.isdir(p) else os.unlink(p))
                    self.record("cache", e.path, action, "older-than-cache_days", bytes=size)
                except Hold as h:
                    self.record("cache", e.path, "hold", str(h))
                except Forbidden as f:
                    self.record("cache", e.path, "refused", str(f))

    # ---- logs already captured in git
    def captured_blobs(self, hashes):
        found = set()
        for repo in self.canonical.values():
            if git(repo, "rev-parse", "--show-object-format").stdout.strip() != "sha1":
                continue
            r = git(repo, "cat-file", "--batch-check", stdin="".join(h + "\n" for h in sorted(hashes - found)), timeout=60)
            found |= {x.split()[0] for x in r.stdout.splitlines() if len(x.split()) == 3 and x.split()[1] == "blob"}
        return found

    def plan_logs(self):
        cands = {}
        for root in self.roots["log_roots"]:
            for e in sorted(os.scandir(root), key=lambda x: x.name):
                try:
                    st = e.stat(follow_symlinks=False)
                    if (e.is_symlink() or not e.is_file(follow_symlinks=False) or st.st_size > 32 << 20
                            or not any(fnmatch.fnmatch(e.name, g) for g in self.cfg.get("log_globs", []))
                            or self.now - st.st_mtime < float(self.cfg.get("log_days", 1)) * 86400
                            or protected(e.path, self.home)):
                        continue
                    data = Path(e.path).read_bytes()
                    cands[e.path] = (hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest(), st.st_size)
                except OSError:
                    continue
        if not cands or not self.canonical:
            return
        try:
            found = self.captured_blobs({h for h, _ in cands.values()})
        except Hold:
            return
        for path, (h, size) in sorted(cands.items()):
            if h in found and self.budget_left():
                try:
                    self.record("log", path, self.gone(path, lambda p=path: os.unlink(p)), "content-in-git " + h[:12], bytes=size)
                except Forbidden as f:
                    self.record("log", path, "refused", str(f))

    def run_all(self):
        self.plan_worktrees()
        self.plan_clones()
        self.plan_build()
        self.plan_caches()
        self.plan_logs()
        for repo in sorted(self.removed_repos):   # one prune per repo, only after a real removal
            git(repo, "worktree", "prune")
        return self.report()

    def report(self):
        probe = next((r for k in ("worktree_roots", "clone_roots", "cache_roots", "log_roots") for r in self.roots[k]), None)
        free = round(shutil.disk_usage(probe).free / 1024**3, 1) if probe else None
        n = lambda *a: sum(x["action"] in a for x in self.actions)
        return {"schema": "repo-reap.v1", "mode": "live" if self.live else "dry-run", "ts": int(self.now),
                "platform": sys.platform, "roots": {k: [str(r) for r in v] for k, v in self.roots.items()},
                "rejected_roots": self.rejected, "cwd_inventory": self.cwd_err or "ok",
                "diskguard": {"floor_gb": DISKGUARD_FLOOR_GB, "free_gb": free,
                              "below_floor": None if free is None else free < DISKGUARD_FLOOR_GB},
                "counts": {"reaped": n("reaped"), "would_reap": n("would-reap"), "held": n("hold"), "refused": n("refused")},
                "bytes": sum(x.get("bytes") or 0 for x in self.actions if x["action"] in ("reaped", "would-reap")),
                "actions": self.actions}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("cmd", choices=["run"])
    ap.add_argument("--config")
    ap.add_argument("--apply", action="store_true", help="delete; also needs live_enabled in the config")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--state", help="directory for repo-reap.json and the lock (default: <runs_dir>/queue when present)")
    a = ap.parse_args(argv)
    home = os.path.expanduser("~")
    cfg = load_config(a.config, home)
    state = a.state or (os.path.join(cfg["runs_dir"], "queue") if cfg["runs_dir"] else "")
    lock = None
    if state and os.path.isdir(state):
        lock = open(os.path.join(state, ".repo-reap.lock"), "w")
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            print("repo-reap already running")
            return 0
    try:
        rep = Reaper(cfg, home, apply=a.apply).run_all()
    finally:
        if lock:
            lock.close()
    if state and os.path.isdir(state):
        tmp = os.path.join(state, ".repo-reap.json.tmp")
        with open(tmp, "w") as f:
            json.dump(rep, f, indent=1)
        os.replace(tmp, os.path.join(state, "repo-reap.json"))
    if a.json:
        print(json.dumps(rep, indent=1))
    else:
        c = rep["counts"]
        print("repo-reap %s: %d reaped, %d would-reap, %d held, %d refused, %.1f MB" % (
            rep["mode"], c["reaped"], c["would_reap"], c["held"], c["refused"], rep["bytes"] / 1e6))
        for x in rep["actions"]:
            print("  %-9s %-9s %s %s" % (x["kind"], x["action"], x["path"], x["reason"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
