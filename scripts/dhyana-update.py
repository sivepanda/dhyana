#!/usr/bin/env python3
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.
"""Dhyana: pull in Zen and CEF releases, unattended, on the build host.

  dhyana-update.py                check both sides, update what has something new
  dhyana-update.py zen|cef        only one side
  dhyana-update.py --dry-run      trial merge / patch check; no build, no branch
  dhyana-update.py --status       print the last report

Each side works in its own git worktree, branch and dhyana-build tree, so one
failing doesn't hold back the other. Nothing is pushed unless --push or --pr
is given. An outcome that needs a person (a conflict, a patch that no longer
applies, a failed build or test) is reported once and not retried until the
base branch or upstream moves; --force retries it.

Exit status: 0 nothing new or updates ready, 1 something needs attention (see
the report), 2 the updater itself could not finish; it retries next time.

See src/zen/engines/backends/cef/UPDATING.md, "Unattended updates".
"""

import argparse
import datetime
import fcntl
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import traceback
import urllib.request
from pathlib import Path

HOME = Path.home()
STATE = Path(os.environ.get("DHYANA_UPDATE_DIR", HOME / "files/dev/projects/dhyana-update"))
REPO = STATE / "repo"  # the updater's own clone; also where the timer runs it from
WORK = STATE / "work"  # one worktree per update
REPORTS = STATE / "reports"
CEF_ARCHIVES = STATE / "engine-archives"
CEF_SRC = STATE / "cef-src"

DHYANA_BUILD = HOME / ".local/bin/dhyana-build"
TREES = HOME / "files/dev/projects/dhyana-trees"  # dhyana-build's; we only enter our own
BASE_TREE = HOME / "files/dev/projects/dhyana-base"  # read only

DEFAULTS = {
    # Branch updates start from: origin/<base> if it exists, else the clone's
    # own <base>.
    "base": "dev",
    "zen_url": "https://github.com/zen-browser/desktop.git",
    # What this host is called in `git fetch <host>:…`.
    "ssh_host": "terra",
    "cef_url": "https://github.com/chromiumembedded/cef.git",
    "cef_config": "release",
    "cef_jobs": 10,
    # Existing CEF checkout to start from (reflink copy, never written to).
    "cef_seed": "",
    "cef_min_free_gb": 200,
}

# Release tags of Zen, kept apart from our own tags.
ZEN_REFS = "refs/dhyana-update/zen"
# The last Zen commit we took. Zen's history is not in ours, so this file, not
# ancestry, says where the next update starts from. Each update rewrites it.
ZEN_BASE = "zen-base.json"
CEF_DIR = "src/zen/engines/backends/cef"
PATCH_ARGS = ["--ignore-space-change", "--ignore-whitespace"]  # surfer's
BLINK_TESTS = ["engine_tabs", "engine_tabs_blink"]
# States that wait for a person, or for new commits.
SETTLED = {"ready", "conflict", "patches", "build", "tests"}


class Attention(Exception):
  """The update stops here and a person has to look. A normal result."""

  def __init__(self, status, headline):
    super().__init__(headline)
    self.status = status


class Deferred(Exception):
  """Could not finish now (host busy, disk full); try again next time."""


def log(message):
  print(f"[{datetime.datetime.now():%H:%M:%S}] {message}", flush=True)


def run(cmd, cwd=None, check=True, env=None, stdin=None):
  """Runs a command and returns the CompletedProcess, output as text."""
  result = subprocess.run(
      [str(c) for c in cmd], cwd=cwd, input=stdin, capture_output=True, text=True,
      errors="surrogateescape", env={**os.environ, **(env or {})})
  if check and result.returncode != 0:
    raise RuntimeError(f"{' '.join(map(str, cmd))[:300]}: exit {result.returncode}\n"
                       f"{(result.stderr or result.stdout)[-2000:]}")
  return result


# Hooks and signing are off: nobody is there to unlock a key.
GIT = ["git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "rerere.enabled=false"]


def git(*args, cwd=REPO, check=True, env=None, stdin=None):
  return run([*GIT, *args], cwd=cwd, check=check, env=env, stdin=stdin)


def out(*args, cwd=REPO):
  return git(*args, cwd=cwd).stdout.strip()


def show(rev, path):
  """A file's content at a commit, or None."""
  result = git("show", f"{rev}:{path}", check=False)
  return result.stdout if result.returncode == 0 else None


def is_ancestor(a, b, cwd=REPO):
  return git("merge-base", "--is-ancestor", a, b, cwd=cwd, check=False).returncode == 0


def zen_base(rev, cwd=REPO):
  """(release, commit) of the Zen that `rev` contains, or None."""
  text = git("show", f"{rev}:{ZEN_BASE}", cwd=cwd, check=False)
  if text.returncode != 0:
    return None
  data = json.loads(text.stdout)
  return data["release"], data["commit"]


def fetch_zen(config, commit):
  """Makes sure the clone has a Zen commit, with the history up to it."""
  if out("rev-parse", "--is-shallow-repository") == "true":
    git("fetch", "-q", "--no-tags", "--unshallow", config["zen_url"], commit)
  elif git("cat-file", "-e", f"{commit}^{{commit}}", check=False).returncode != 0:
    git("fetch", "-q", "--no-tags", config["zen_url"], commit)


def in_progress(worktree):
  """Whether a cherry-pick is open in the worktree."""
  return git("rev-parse", "-q", "--verify", "CHERRY_PICK_HEAD", cwd=worktree, check=False).returncode == 0


def firefox_version(surfer_json):
  return json.loads(surfer_json)["version"]


# ---------------------------------- report -----------------------------------


class Report:
  """One Markdown file per run, rewritten after every step."""

  def __init__(self, name):
    self.path = REPORTS / f"{name}.md"
    self.sections = {}
    self.name = name

  def side(self, title):
    return Section(self, title)

  def write(self):
    REPORTS.mkdir(parents=True, exist_ok=True)
    text = f"# Dhyana updates, {self.name}\n"
    for title, lines in self.sections.items():
      text += f"\n## {title}\n\n" + "\n".join(lines) + "\n"
    self.path.write_text(text, errors="replace")
    latest = REPORTS / "latest.md"
    tmp = REPORTS / ".latest.tmp"
    tmp.write_text(text, errors="replace")
    tmp.replace(latest)


class Section:

  def __init__(self, report, title):
    self.report = report
    self.lines = report.sections.setdefault(title, ["**Running.**", ""])
    self.title = title

  def headline(self, text):
    self.lines[0] = f"**{text}**"
    log(f"{self.title}: {text}")
    self.report.write()

  def add(self, text, details=()):
    details = list(details)
    self.lines.append(f"- {text}")
    self.lines += [f"  - {d}" for d in details]
    log(f"{self.title}: {text}")
    for d in details:
      log(f"    {d}")
    self.report.write()

  def text(self):
    return "\n".join(self.lines)


def code(text):
  """Commit subjects and paths go in backticks, so an @name never notifies."""
  return "`" + text.replace("`", "'") + "`"


def plural(count, noun):
  return f"{count} {noun}" if count == 1 else f"{count} {noun}{'es' if noun.endswith('ch') else 's'}"


def capped(items, limit=40):
  items = list(items)
  return items if len(items) <= limit else items[:limit] + [f"… and {len(items) - limit} more"]


# ------------------------------- dhyana-build --------------------------------


class Builder:
  """dhyana-build, used so that other sessions' jobs go first."""

  def __init__(self, options, logs):
    self.options = options
    self.logs = logs
    self.count = 0

  def busy(self):
    """Who is using or waiting for the host, as dhyana-build sees it."""
    listing = run([DHYANA_BUILD, "list"]).stdout
    return [l for l in listing.splitlines() if re.match(r"(slot \d+:|queued |exclusive:)", l)]

  def wait(self, what, busy=None):
    """Waits until the host is free, so our job never queues ahead of others."""
    if self.options.queue:
      return
    busy = busy or self.busy
    deadline = time.time() + self.options.max_wait * 3600
    said = False
    while True:
      holders = busy()
      if not holders:
        return
      if time.time() > deadline:
        raise Deferred(f"{what}: the host was busy for {self.options.max_wait:g} h ({'; '.join(holders)})")
      if not said:
        log(f"waiting for the host before {what}: {'; '.join(holders)}")
        said = True
      time.sleep(30)

  def logged(self, name, cmd, cwd=None, env=None):
    """Runs a long command with its output in a log. Returns (status, log)."""
    self.count += 1
    path = self.logs / f"{self.count:02d}-{re.sub(r'[^A-Za-z0-9_.-]+', '-', name)}.log"
    log(f"{name}: {path}")
    start = time.time()
    with open(path, "wb") as fh:
      status = subprocess.run([str(c) for c in cmd], cwd=cwd, stdin=subprocess.DEVNULL, stdout=fh,
                              stderr=subprocess.STDOUT, env={**os.environ, **(env or {})}).returncode
    log(f"{name}: exit {status} after {time.time() - start:.0f}s")
    return status, path

  def call(self, *args):
    """One dhyana-build job. Returns (status, its full log)."""
    self.wait(f"dhyana-build {' '.join(args)}")
    status, path = self.logged("-".join(args), [DHYANA_BUILD, *args])
    match = re.search(r"^dhyana-build: log: (.+)$", path.read_text(errors="replace"), re.M)
    return status, Path(match[1]) if match else path


class Tree:
  """One of the updater's own dhyana-build trees (upd-zen, upd-cef, upd-base)."""

  def __init__(self, name, builder):
    self.name = name
    self.builder = builder
    self.path = TREES / name / "tree"
    self.engine = self.path / "engine"
    self.stamp = self.path / ".surfer/dhyana-engine-version"

  def engine_version(self):
    # dhyana-build falls back to the base's version in the same way.
    stamp = self.stamp if self.stamp.exists() else BASE_TREE / ".surfer/dhyana-engine-version"
    return stamp.read_text().strip()

  def sync(self, worktree):
    """Hands the worktree's files to dhyana-build, which applies them when building."""
    sync = Path(run([DHYANA_BUILD, "path", self.name]).stdout.strip())
    if sync != TREES / self.name / "sync":
      raise RuntimeError(f"unexpected sync directory {sync}")
    run(["rsync", "-a", "--delete", "--exclude=/.git", "--exclude=/engine", "--exclude=/engine-deps",
         "--exclude=/node_modules", f"{worktree}/", f"{sync}/"])
    return sync

  def create(self, worktree):
    """Makes the tree if needed, without building it.

    dhyana-build has no command for that, but it makes the tree and then stops
    when the source wants another Firefox than the tree has.
    """
    sync = self.sync(worktree)
    if self.path.is_dir():
      return
    surfer = json.loads((sync / "surfer.json").read_text())
    surfer["version"]["version"] = "0-create-only"
    (sync / "surfer.json").write_text(json.dumps(surfer))
    _, path = self.builder.call("build", self.name)
    self.sync(worktree)
    if not self.path.is_dir():
      raise RuntimeError(f"dhyana-build did not create the tree {self.name}; see {path}")

  def set_firefox(self, version):
    """Moves the tree's Firefox source to `version` in place.

    Only files that differ between the two releases are touched, so the object
    directory stays valid. The same preparation in dhyana-build (refresh-base)
    is for the shared base tree, which the updater never changes.
    """
    want = version["version"]
    have = self.engine_version()
    if want == have:
      return None
    log(f"{self.name}: Firefox {have} -> {want}")
    source = firefox_source(version)
    index = STATE / "firefox/index.tmp"
    index.unlink(missing_ok=True)
    engine_git = self.engine / ".git"
    env = {"GIT_DIR": str(engine_git), "GIT_WORK_TREE": str(source), "GIT_INDEX_FILE": str(index)}
    # What surfer's `init` commits, with the previous Firefox as the parent.
    git("add", "-f", "-A", ".", cwd=source, env=env)
    tree = git("write-tree", cwd=source, env=env).stdout.strip()
    index.unlink(missing_ok=True)
    old = out("rev-parse", "HEAD", cwd=self.engine)
    new = git("commit-tree", tree, "-p", old, "-m", f"Firefox {want}", cwd=self.engine).stdout.strip()
    changed = {"A": [], "M": [], "D": [], "T": []}
    fields = out("diff-tree", "-r", "-z", "--no-renames", "--name-status", old, new, cwd=self.engine).split("\0")
    for status, path in zip(fields[::2], fields[1::2]):
      changed[status].append(path)
    # Patched files that Firefox didn't touch keep their content and mtime.
    git("reset", "-q", "--mixed", new, cwd=self.engine)
    present = changed["A"] + changed["M"] + changed["T"]
    if present:
      git("checkout", "-q", "HEAD", "--pathspec-from-file=-", "--pathspec-file-nul", cwd=self.engine,
          env={"GIT_LITERAL_PATHSPECS": "1"}, stdin="\0".join(present))
    for path in changed["D"]:
      (self.engine / path).unlink(missing_ok=True)
    everything = present + changed["D"]
    if "CLOBBER" in everything:
      for objdir in self.engine.glob("obj-*"):
        shutil.rmtree(objdir)
    self.stamp.write_text(want + "\n")
    shutil.rmtree(source, ignore_errors=True)
    return have, want, len(everything)

  def fetch_cef(self, worktree, env=None):
    """Unpacks the CEF that engines.json pins into the tree. Returns a description."""
    shutil.copy2(worktree / "engines.json", self.path / "engines.json")
    shutil.copytree(worktree / "scripts", self.path / "scripts", dirs_exist_ok=True)
    result = run(["node", "scripts/fetch-engines.mjs"], cwd=self.path, env=env)
    warnings = [l.split("warning: ", 1)[1] for l in result.stdout.splitlines() if "warning: " in l]
    stamp = json.loads((self.path / "engine-deps/cef/linux64/.dhyana-engine.json").read_text())
    kind = "patched" if "_dhyana-" in stamp["file"] else "stock"
    return f"CEF {stamp['version'].split('+')[0]}, {kind}", warnings

  def toolchain_env(self):
    """Keeps toolchain changes that come with a new Firefox out of ~/.mozbuild.

    configure downloads the toolchains Firefox pins into the state directory,
    which all trees share.
    """
    base = out("rev-parse", "HEAD", cwd=BASE_TREE / "engine")
    paths = ["taskcluster", "build", "python/mozboot"]
    same = git("cat-file", "-e", f"{base}^{{commit}}", cwd=self.engine, check=False).returncode == 0 and \
        git("diff", "--quiet", base, "HEAD", "--", *paths, cwd=self.engine, check=False).returncode == 0
    if same:
      return {}
    private = STATE / "mozbuild"
    if not private.exists():
      tmp = STATE / "mozbuild.tmp"
      shutil.rmtree(tmp, ignore_errors=True)
      run(["cp", "-a", "--reflink=auto", HOME / ".mozbuild", tmp])
      tmp.rename(private)
    return {"MOZBUILD_STATE_PATH": str(private)}


def fetch(url, dest=None):
  request = urllib.request.Request(url, headers={"User-Agent": "updater/1.0"})
  with urllib.request.urlopen(request, timeout=120) as response:
    if dest is None:
      return response.read()
    with open(dest, "wb") as fh:
      shutil.copyfileobj(response, fh, 1 << 20)


def firefox_source(version):
  """Downloads, checks and unpacks a Firefox release. Returns its directory."""
  want = version["version"]
  directory = STATE / "firefox"
  directory.mkdir(parents=True, exist_ok=True)
  name = f"firefox-{want}.source.tar.xz"
  root = "https://archive.mozilla.org/pub/firefox"
  for base in (f"{root}/releases/{want}",
               f"{root}/candidates/{want}-candidates/build{version.get('candidateBuild', 1)}"):
    try:
      sums = fetch(f"{base}/SHA256SUMS").decode()
      break
    except OSError:
      continue
  else:
    raise RuntimeError(f"no Firefox {want} source on archive.mozilla.org")
  expected = next(l.split()[0] for l in sums.splitlines() if l.endswith(f"source/{name}"))
  archive = directory / name
  log(f"downloading {base}/source/{name}")
  fetch(f"{base}/source/{name}", archive)
  with open(archive, "rb") as fh:
    actual = hashlib.file_digest(fh, "sha256").hexdigest()
  if actual != expected:
    archive.unlink()
    raise RuntimeError(f"{name}: sha256 {actual}, expected {expected}")
  source = directory / f"source-{want}"
  shutil.rmtree(source, ignore_errors=True)
  source.mkdir()
  run(["tar", "-xf", archive, "-C", source, "--strip-components=1", "--no-same-owner"])
  archive.unlink()
  return source


# -------------------------------- patch files --------------------------------


def patch_targets(patch):
  """Firefox files a patch touches, as (old, new) paths; None for /dev/null."""
  targets = []
  for block in re.split(r"^(?=diff --git )", patch, flags=re.M):
    header = block.split("\n@@", 1)[0]
    paths = {}
    for side, path in re.findall(r"^(---|\+\+\+) (\S.*?)\t?$", header, re.M):
      paths[side] = None if path == "/dev/null" else re.sub(r"^[ab]/", "", path)
    if paths:
      targets.append((paths.get("---"), paths.get("+++")))
    else:
      match = re.match(r"diff --git a/(.*) b/(.*)$", header.split("\n", 1)[0])
      if match:
        targets.append((match[1], match[2]))
  return targets


def failed_patches(engine, worktree):
  """Applies all of src/**/*.patch to a pristine copy of the files they touch.

  `surfer import` stops at the first patch that fails; this lists all of them.
  Returns [(patch, [git's messages])].
  """
  patches = sorted((worktree / "src").rglob("*.patch"))
  wanted = set()
  for patch in patches:
    for old, new in patch_targets(patch.read_text(errors="surrogateescape")):
      wanted |= {p for p in (old, new) if p}
  failures = []
  with tempfile.TemporaryDirectory(dir=STATE) as tmp:
    present = git("ls-tree", "-r", "-z", "--name-only", "HEAD", cwd=engine).stdout.split("\0")
    listing = "\0".join(sorted(wanted & set(present)))
    index = {"GIT_INDEX_FILE": f"{tmp}/index"}
    git("read-tree", "HEAD", cwd=engine, env=index)
    git("checkout-index", "-z", "--stdin", f"--prefix={tmp}/files/", cwd=engine, env=index, stdin=listing)
    files = Path(tmp) / "files"
    files.mkdir(exist_ok=True)
    git("init", "-q", cwd=files)
    for patch in patches:
      result = git("apply", *PATCH_ARGS, patch, cwd=files, check=False)
      if result.returncode != 0:
        messages = [l for l in result.stderr.splitlines() if l.startswith("error:")]
        failures.append((str(patch.relative_to(worktree)), messages or [result.stderr.strip()[-300:]]))
  return failures


class FirefoxFiles:
  """Single unpatched Firefox files, from a local engine or Mozilla's server."""

  def __init__(self):
    self.cache = {}

  def get(self, version, path):
    key = (version["version"], path)
    if key not in self.cache:
      self.cache[key] = self.read(version, path)
    return self.cache[key]

  def read(self, version, path):
    want = version["version"]
    for tree in (BASE_TREE, TREES / "upd-zen/tree"):
      stamp = tree / ".surfer/dhyana-engine-version"
      if stamp.exists() and stamp.read_text().strip() == want:
        result = git("show", f"HEAD:{path}", cwd=tree / "engine", check=False)
        if result.returncode == 0:
          return result.stdout
    tag = want.replace(".", "_")
    for suffix in ("RELEASE", f"BUILD{version.get('candidateBuild', 1)}"):
      url = f"https://hg.mozilla.org/releases/mozilla-release/raw-file/FIREFOX_{tag}_{suffix}/{path}"
      try:
        return fetch(url).decode(errors="surrogateescape")
      except OSError:
        continue
    raise RuntimeError(f"could not read {path} of Firefox {want}")


def merge_patch(path, revisions, firefox):
  """Merges a .patch that both Zen and Dhyana changed, as source code.

  Merging .patch files as text conflicts on every shifted line number, and can
  silently produce a wrong hunk. So apply the three versions to the Firefox
  file each was made for, let git merge the results, and take the diff again.
  This is git's ordinary merge: edits that overlap still conflict.

  revisions: (last Zen we took, ours, new Zen). Returns (patch text, None) or
  (None, conflict excerpt); raises if a side can't be reconstructed.
  """
  patches = [show(rev, path) for rev in revisions]
  if None in patches:
    raise RuntimeError("added or deleted on one side")
  targets = [patch_targets(p) for p in patches]
  if len(targets[0]) != 1 or targets[0] != targets[1] or targets[0] != targets[2] or \
      targets[0][0][0] != targets[0][0][1]:
    raise RuntimeError("the patch does not change exactly one existing file")
  target = targets[0][0][0]
  versions = [firefox_version(show(rev, "surfer.json")) for rev in revisions]
  with tempfile.TemporaryDirectory(dir=STATE) as tmp:
    tmp = Path(tmp)
    rendered = []
    for name, patch, version in zip(("base", "dhyana", "zen"), patches, versions):
      side = tmp / name
      (side / target).parent.mkdir(parents=True)
      (side / target).write_text(firefox.get(version, target), errors="surrogateescape")
      git("init", "-q", cwd=side)
      git("apply", *PATCH_ARGS, "-", cwd=side, stdin=patch)
      rendered.append(side / target)
    base, ours, theirs = rendered
    merged = git("merge-file", "-p", "--diff3", "-L", "dhyana", "-L", "merge base", "-L", "zen", ours, base,
                 theirs, cwd=tmp, check=False)
    if merged.returncode != 0:
      blocks = re.findall(r"^<<<<<<< dhyana\n.*?^>>>>>>> zen$", merged.stdout, re.M | re.S)
      return None, blocks
    # Firefox's own changes came in with Zen's side, so diff against that one.
    final = tmp / "final"
    (final / target).parent.mkdir(parents=True)
    (final / target).write_text(firefox.get(versions[2], target), errors="surrogateescape")
    git("init", "-q", cwd=final)
    git("add", "-f", "-A", cwd=final)
    (final / target).write_text(merged.stdout, errors="surrogateescape")
    diff = git("-c", "core.abbrev=40", "diff", "--full-index", "--no-ext-diff", "--no-color", cwd=final).stdout
    return diff, None


# --------------------------------- updates -----------------------------------


class Side:
  """What the two sides have in common: state, worktree, build and tests."""

  name = ""

  def __init__(self, options, config, state, report, builder, base):
    self.options = options
    self.config = config
    self.state = state.setdefault(self.name, {})
    self.report = report
    self.builder = builder
    self.base = base
    self.section = None
    self.branch = None
    self.worktree = None

  def settled(self, key):
    return not self.options.force and self.state.get("key") == key and self.state.get("status") in SETTLED

  def open_worktree(self, label):
    """The worktree of this update. One left over from an earlier run is reused."""
    self.branch = f"update/{self.name}-{label}"
    self.worktree = WORK / f"{self.name}-{label}"
    if self.worktree.exists():
      return
    self.prune()
    WORK.mkdir(parents=True, exist_ok=True)
    git("worktree", "prune")
    if git("rev-parse", "-q", "--verify", f"refs/heads/{self.branch}", check=False).returncode == 0:
      git("worktree", "add", "-q", self.worktree, self.branch)
    else:
      git("worktree", "add", "-q", "-b", self.branch, self.worktree, self.base)

  def prune(self):
    """Removes earlier worktrees of this side, unless someone worked in them."""
    for old in WORK.glob(f"{self.name}-*"):
      if git("status", "--porcelain", cwd=old, check=False).stdout.strip():
        fingerprint = self.fingerprint(old)
        if fingerprint != self.state.get("conflict_fingerprint", {}).get(old.name):
          self.section.add(f"Kept {code(str(old))}: it has changes that aren't committed")
          continue
        git("cherry-pick", "--abort", cwd=old, check=False)
      git("worktree", "remove", "--force", old)

  @staticmethod
  def fingerprint(worktree):
    state = git("status", "--porcelain=v2", cwd=worktree).stdout + git("diff", cwd=worktree).stdout
    return hashlib.sha256(state.encode(errors="surrogateescape")).hexdigest()

  def tree(self):
    return Tree(f"upd-{self.name}", self.builder)

  def prepare(self, tree, worktree, cef_env=None):
    """Everything before the build that doesn't need the build slot."""
    if self.options.fresh and tree.path.exists():
      self.builder.call("clean", tree.name)
    tree.create(worktree)
    moved = tree.set_firefox(firefox_version((worktree / "surfer.json").read_text()))
    if moved:
      self.section.add(f"Firefox {moved[0]} → {moved[1]} in the build tree {code(tree.name)}: {moved[2]} files changed")
    if (worktree / "engines.json").exists():
      cef, warnings = tree.fetch_cef(worktree, cef_env)
      self.section.add(f"Engine for this build: {cef}", warnings)

  def check_patches(self, tree, worktree):
    failures = failed_patches(tree.engine, worktree)
    if not failures:
      count = len(list((worktree / "src").rglob("*.patch")))
      self.section.add(f"All {count} Firefox patches apply")
      return
    details, taken = [], zen_base("HEAD", worktree)
    for path, messages in failures:
      # Dhyana's patches are the ones that differ from Zen's.
      ours = not taken or show(taken[1], path) != (worktree / path).read_text(errors="surrogateescape")
      details.append(f"{code(path)}{' (has Dhyana changes)' if ours else ''}: " + "; ".join(messages))
    self.section.add(f"{plural(len(failures), 'Firefox patch')} not applying", details)
    raise Attention("patches", f"{plural(len(failures), 'Firefox patch')} not applying")

  def build(self, tree, worktree):
    tree.sync(worktree)
    with extra_env(tree.toolchain_env()):
      status, path = self.builder.call("build", tree.name)
    if status == 0:
      self.section.add(f"Build passed ({code(str(path))})")
      return
    text = path.read_text(errors="replace")
    errors = [l.strip()[:300] for l in text.splitlines()
              if re.search(r"(^|[\s:])(fatal )?error(\[E\d+\])?:|^ERROR|\[FAIL\]|dhyana-build: .*failed", l)]
    details = [code(e) for e in dict.fromkeys(errors)] or [code(l[:300]) for l in text.splitlines()[-10:]]
    self.section.add(f"Build failed ({code(str(path))})", capped(details, 15))
    raise Attention("build", "the build fails")

  def test_groups(self, worktree):
    if self.options.tests:
      return self.options.tests
    if self.name == "cef":
      return ["--gtest", *BLINK_TESTS]
    root = worktree / "src/zen/tests"
    # mochitests/ holds Firefox's own tests, one directory per component.
    return ["--gtest", *sorted(str(p.parent.relative_to(root)) for p in root.rglob("browser.toml"))]

  def test(self, tree, worktree):
    """Runs the tests one directory at a time, so that others get the slot in between."""
    failed, checks, groups = {}, 0, self.test_groups(worktree)
    for group in groups:
      ran, failures = self.run_group(tree, group)
      if failures:  # once more, to tell flaky tests apart
        again_ran, again = self.run_group(tree, group)
        flaky = sorted(set(failures) - set(again))
        if flaky and again_ran:
          self.section.add(f"Flaky in {code(group)}: failed once, then passed", map(code, flaky))
        failures = again
        ran = again_ran or ran
      checks += ran
      if failures:
        failed[group] = failures
    count = sum(map(len, failed.values()))
    if not failed:
      self.section.add(f"Tests passed: {checks} checks in {len(groups)} groups")
      return
    known = self.baseline(failed)
    new = {(g, t): m for g, tests in failed.items() for t, m in tests.items() if t not in known.get(g, {})}
    old = [f"{code(t)} in {code(g)}" for g, tests in failed.items() for t in tests if t in known.get(g, {})]
    if old:
      self.section.add(f"{plural(len(old), 'test file')} failing without the update too", capped(old))
    if new:
      self.section.add(f"{len(new)} of {count} failing test files are new ({checks} checks ran)",
                       capped(f"{code(t)}: {m}" for (_, t), m in new.items()))
      raise Attention("tests", f"{plural(len(new), 'test file')} failing only with the update")
    self.section.add(f"No new test failures: {checks} checks in {len(groups)} groups")

  def run_group(self, tree, group):
    _, path = self.builder.call("test", tree.name, group)
    return parse_tests(path.read_text(errors="replace"))

  def baseline(self, failed):
    """Runs the failing groups on the base branch without the update.

    Results are kept per base commit, so this builds at most once for each.
    """
    store = self.state.setdefault("baseline", {})
    if store.get("base") != self.base:
      store.clear()
      store.update(base=self.base, groups={})
    missing = [g for g in failed if g not in store["groups"]]
    if missing:
      log(f"checking whether {', '.join(missing)} also fail without the update")
      worktree = WORK / "base"
      if worktree.exists():
        git("checkout", "-q", "--detach", self.base, cwd=worktree)
      else:
        git("worktree", "add", "-q", "--detach", worktree, self.base)
      tree = Tree("upd-base", self.builder)
      try:
        quiet = self.section
        self.section = Report("baseline").side("baseline")  # not part of the summary
        self.section.report.write = lambda: None
        self.prepare(tree, worktree)
        self.build(tree, worktree)
      except (Attention, RuntimeError) as error:
        self.section = quiet
        self.section.add(f"Could not build the base branch to compare with: {error}")
        return store["groups"]
      finally:
        self.section = quiet
      for group in missing:
        store["groups"][group] = self.run_group(tree, group)[1]
    return store["groups"]

  def publish(self):
    if not (self.options.push or self.options.pr):
      self.section.add("Not pushed")
      return
    git("push", self.config["origin"], f"+refs/heads/{self.branch}:refs/heads/{self.branch}")
    self.section.add(f"Pushed {code(self.branch)}")
    if self.options.pr:
      match = re.search(r"github\.com[:/](.+?)(\.git)?$", self.config["origin"])
      body = self.section.text() + "\n"
      # --repo: never the project this one was forked from.
      result = run(["gh", "pr", "create", "--repo", match[1], "--base", self.config["base"], "--head",
                    self.branch, "--title", self.title(), "--body-file", "-"], cwd=REPO, stdin=body)
      self.section.add(f"Pull request: {result.stdout.strip()}")

  def branch_line(self):
    where = self.config["ssh_host"]
    self.section.add(f"Branch {code(self.branch)} at {code(out('rev-parse', '--short', self.branch))}, from "
                     f"{code(self.config['base'])} {code(self.base[:9])}. To get it: "
                     f"{code(f'git fetch {where}:{REPO} {self.branch}:{self.branch}')}")

  def finish(self, key, status, headline):
    self.state.update(key=key, status=status, headline=headline, branch=self.branch,
                      report=str(self.report.path), time=f"{datetime.datetime.now():%F %T}")
    self.section.headline(headline)

  def go(self):
    """Returns the side's status: current, or one of SETTLED."""
    found = self.find()
    if not found:
      return "current"
    key, self.section = found, self.report.side(self.heading())
    if self.settled(key):
      self.section.lines[:] = []
      del self.report.sections[self.section.title]
      log(f"{self.heading()}: nothing new since the last report ({self.state['headline']}; "
          f"{self.state['report']})")
      return "current"
    self.section.add(f"Base: {code(self.config['base'])} at {code(out('log', '-1', '--format=%h %s', self.base))}")
    if self.options.dry_run:
      self.dry_run()
      self.section.lines[0] = "**Dry run: nothing was built and no branch was made.**"
      self.report.write()
      return "current"
    try:
      self.update()
      if self.options.no_build:
        self.section.headline("Merged, not built (--no-build)")
        self.state.pop("key", None)
        return "current"
      self.finish(key, "ready", f"Ready to merge: {self.branch}")
      self.publish()
      return "ready"
    except Attention as attention:
      self.finish(key, attention.status, f"Needs attention: {attention}")
      return attention.status


class extra_env:

  def __init__(self, env):
    self.env = env

  def __enter__(self):
    self.saved = {k: os.environ.get(k) for k in self.env}
    os.environ.update(self.env)

  def __exit__(self, *_):
    for key, value in self.saved.items():
      if value is None:
        os.environ.pop(key, None)
      else:
        os.environ[key] = value


def parse_tests(text):
  """(checks run, {test file: first message}) from a mach test log."""
  ran = sum(int(n) for n in re.findall(r"^Ran (\d+) checks", text, re.M))
  unexpected = sum(int(n) for n in re.findall(r"^Unexpected results: (\d+)", text, re.M))
  failures = {}
  for summary in re.findall(r"^Error Summary\n-+\n(.*?)(?=^\S[^\n]*\n~~~|\Z)", text, re.M | re.S):
    current = None
    for line in summary.splitlines():
      match = re.match(r"\s+(FAIL|TIMEOUT|CRASH|ERROR|KNOWN-INTERMITTENT-\S+|\[\S+\]|PASS|NOTRUN) (.*)", line)
      if match and current:
        failures.setdefault(current, f"{match[1]} {match[2]}"[:240])
      elif line and not line[0].isspace() and re.match(r"[\w./:-]+$", line):
        current = line.strip()
  if not ran:
    failures["(the run)"] = "no tests ran: " + " ".join(text.strip().splitlines()[-3:])[-240:]
  elif unexpected and not failures:
    failures["(the run)"] = f"{unexpected} unexpected results"
  return ran, failures


# ----------------------------------- Zen --------------------------------------


def version_key(tag):
  """Orders release tags such as 1.27b and 1.27.1b; None for anything else."""
  match = re.fullmatch(r"(\d+(?:\.\d+)*)[a-z]?", tag)
  return tuple(map(int, match[1].split("."))) if match else None


class Zen(Side):
  """Lands a Zen release as one commit with one parent.

  The commit is a cherry-pick of a synthetic one that goes from the Zen we last
  took (zen-base.json) to the new release. That makes git merge against that
  Zen, so a conflict settled in one update isn't there in the next, as it would
  be after `git merge --squash`, which doesn't record what was merged.
  """

  name = "zen"

  def heading(self):
    return "Zen"

  def title(self):
    return f"chore(zen): update to {self.release}"

  def find(self):
    url = self.config["zen_url"]
    taken = zen_base(self.base)
    if not taken:
      raise RuntimeError(f"{self.config['base']} has no {ZEN_BASE}")
    self.taken_release, self.taken = taken
    repo = re.search(r"github\.com[:/](.+?)(\.git)?$", url)[1]
    releases = [r["tag_name"] for r in json.loads(fetch(f"https://api.github.com/repos/{repo}/releases?per_page=50"))
                if not r["draft"] and not r["prerelease"] and version_key(r["tag_name"])]
    releases.sort(key=version_key)
    self.release = self.options.zen_release or releases[-1]
    # An annotated tag is followed by its commit, as ^{}.
    refs = run(["git", "ls-remote", "--exit-code", url, f"refs/tags/{self.release}",
                f"refs/tags/{self.release}^{{}}"]).stdout.split()
    self.upstream = refs[-2]
    key = f"{self.base} {self.release} {self.upstream}"
    if self.upstream == self.taken:
      log(f"Zen: up to date at {self.release}")
      return None
    if self.settled(key):
      return key
    fetch_zen(self.config, self.taken)
    git("fetch", "-q", "--no-tags", url, f"+refs/tags/{self.release}:{ZEN_REFS}/{self.release}")
    if is_ancestor(self.upstream, self.taken):
      log(f"Zen: up to date; {self.release} is older than the {self.taken[:9]} we have")
      return None
    # Without a recorded release (the fork point), go by what that commit has.
    self.between = [r for r in releases if version_key(r) <= version_key(self.release)]
    if self.taken_release:
      self.between = [r for r in self.between if version_key(r) > version_key(self.taken_release)]
    else:
      tags = run(["git", "ls-remote", "--tags", url]).stdout.split()
      commits = {ref.removeprefix("refs/tags/").removesuffix("^{}"): sha for sha, ref in zip(tags[::2], tags[1::2])}
      had = [version_key(r) for r in self.between if is_ancestor(commits[r], self.taken)]
      self.between = [r for r in self.between if version_key(r) > max(had, default=())]
    return key

  def describe(self):
    commits = out("log", "--no-merges", "--format=%h %s", f"{self.taken}..{self.upstream}").splitlines()
    old = firefox_version(show(self.taken, "surfer.json"))["version"]
    new = firefox_version(show(self.upstream, "surfer.json"))["version"]
    moved = f"; Firefox {old} → {new}" if old != new else f"; Firefox stays at {new}"
    self.section.add(f"Zen {self.taken_release or code(self.taken[:9])} → {self.release}{moved}")
    self.section.add(f"Releases since then: {', '.join(self.between)}")
    self.section.add(f"{plural(len(commits), 'new Zen commit')}, up to {code(self.upstream[:9])}",
                     capped(map(code, commits)))
    if not is_ancestor(self.taken, self.upstream):
      self.section.add(f"{self.release} does not contain the Zen commit we have ({code(self.taken[:9])}). What only "
                       "that one has is taken out again")

  def synthetic(self):
    """A commit that changes the Zen we took into the new release."""

    def tree(commit, record):
      blob = git("hash-object", "-w", "--stdin", stdin=record).stdout.strip()
      listing = git("ls-tree", "-z", commit).stdout + f"100644 blob {blob}\t{ZEN_BASE}\0"
      return git("mktree", "-z", stdin=listing).stdout.strip()

    record = json.dumps({"release": self.release, "commit": self.upstream}, indent=2) + "\n"
    before = git("commit-tree", tree(self.taken, show(self.base, ZEN_BASE)), "-m", "the Zen we have").stdout.strip()
    return git("commit-tree", tree(self.upstream, record), "-p", before, "-m", self.title()).stdout.strip()

  def merge(self, worktree):
    """Applies the release in the worktree and commits. Raises Attention on conflicts."""
    pick = self.synthetic()
    # Not committed yet: a merge that is clean as text can still conflict below.
    result = git("cherry-pick", "--no-commit", pick, cwd=worktree, check=False)
    if result.returncode not in (0, 1):
      raise RuntimeError(f"git cherry-pick did not start: {result.stderr[-500:]}")

    def changed(rev):
      return set(out("diff", "--name-only", self.taken, rev, "--", "*.patch").splitlines())

    firefox, remade, excerpts = FirefoxFiles(), [], {}
    for path in sorted(changed(self.base) & changed(self.upstream)):
      try:
        text, conflict = merge_patch(path, (self.taken, self.base, self.upstream), firefox)
      except (RuntimeError, OSError) as error:
        log(f"{path}: merged as text ({str(error).splitlines()[0]})")
        continue
      if conflict:
        excerpts[path] = conflict
      else:
        (worktree / path).write_text(text, errors="surrogateescape")
        git("add", path, cwd=worktree)
        remade.append(path)
    if remade:
      self.section.add("Patches changed by both Zen and Dhyana, merged as Firefox source without overlapping "
                       "edits", map(code, remade))
    unmerged = out("diff", "--name-only", "--diff-filter=U", cwd=worktree).splitlines()
    conflicts = sorted(set(unmerged) | set(excerpts))
    if not conflicts:
      git("commit", "-q", "-m", self.title(), cwd=worktree)
      return
    # Lets `git cherry-pick --continue` finish it with the right message.
    git("update-ref", "CHERRY_PICK_HEAD", pick, cwd=worktree)
    git_dir = Path(out("rev-parse", "--absolute-git-dir", cwd=worktree))
    (git_dir / "MERGE_MSG").write_text(self.title() + "\n")
    details = []
    for path in conflicts:
      ours = show(self.taken, path) != show(self.base, path)
      culprits = out("log", "--no-merges", "--format=%h %s", f"{self.taken}..{self.upstream}", "--", path).splitlines()
      details.append(f"{code(path)}{' (has Dhyana changes)' if ours else ''}, changed upstream by "
                     f"{', '.join(map(code, culprits))}")
      for block in excerpts.get(path, [])[:3]:
        details.append("overlapping edits in the Firefox source it patches:\n\n    ```\n    " +
                       "\n    ".join(block.splitlines()[:40]) + "\n    ```")
    self.section.add(f"{plural(len(conflicts), 'file')} in conflict", details)
    raise Attention("conflict", f"{plural(len(conflicts), 'file')} in conflict with Zen {self.release}")

  def dry_run(self):
    self.describe()
    WORK.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=WORK, prefix="dry-") as tmp:
      worktree = Path(tmp) / "zen"
      git("worktree", "add", "-q", "--detach", worktree, self.base)
      try:
        self.merge(worktree)
        self.section.add("The merge is clean")
        want = firefox_version((worktree / "surfer.json").read_text())["version"]
        tree = self.tree()
        engine = tree.engine if tree.path.exists() and tree.engine_version() == want else BASE_TREE / "engine"
        have = (engine.parent / ".surfer/dhyana-engine-version").read_text().strip()
        if have != want:
          self.section.add(f"Firefox patches not checked: no Firefox {want} source here yet (a real run gets it)")
        else:
          failures = failed_patches(engine, worktree)
          self.section.add(f"{plural(len(failures), 'Firefox patch')} not applying",
                           [f"{code(p)}: {'; '.join(m)}" for p, m in failures])
      except Attention:
        pass
      finally:
        git("worktree", "remove", "--force", worktree)

  def update(self):
    self.describe()
    self.open_worktree(f"{self.release}-on-{self.base[:8]}")
    if (zen_base("HEAD", self.worktree) or (None, None))[1] == self.upstream:
      self.section.add("Using the update that is already on the branch")
      if out("status", "--porcelain", cwd=self.worktree):
        raise Attention("conflict", f"{self.worktree} has changes that aren't committed")
    else:
      if in_progress(self.worktree) or out("status", "--porcelain", cwd=self.worktree):
        if self.fingerprint(self.worktree) != self.state.get("conflict_fingerprint", {}).get(self.worktree.name):
          raise Attention("conflict", f"{self.worktree} has an update someone is working on")
        git("cherry-pick", "--abort", cwd=self.worktree, check=False)
      git("reset", "-q", "--hard", self.base, cwd=self.worktree)
      try:
        self.merge(self.worktree)
      except Attention:
        self.state["conflict_fingerprint"] = {self.worktree.name: self.fingerprint(self.worktree)}
        self.section.add(f"The update is open in {code(str(self.worktree))} on {self.config['ssh_host']}. Resolve and "
                         f"{code('git add')} the files, run {code('git cherry-pick --continue')}, then "
                         f"{code('dhyana-update.py zen --force')} to build and test it")
        raise
    self.branch_line()
    if self.options.no_build:
      return
    tree = self.tree()
    self.prepare(tree, self.worktree)
    self.check_patches(tree, self.worktree)
    self.build(tree, self.worktree)
    self.test(tree, self.worktree)


# ----------------------------------- CEF --------------------------------------


class Cef(Side):
  name = "cef"

  def heading(self):
    return "CEF"

  def title(self):
    return f"build(cef): update to {self.version.split('+')[0]}"

  def find(self):
    if show(self.base, "engines.json") is None:
      log(f"CEF: {self.config['base']} has no engines.json; nothing to update")
      return None
    checkout = REPO  # at the base commit
    args = ["--cef", self.options.cef] if self.options.cef else []
    result = run(["node", "scripts/bump-engines.mjs", "--json", *args], cwd=checkout)
    pick = json.loads(result.stdout.strip().splitlines()[-1])
    self.pinned, self.version, self.pick = pick["pinned"], pick["pick"], pick
    if self.version == self.pinned or not (pick["newer"] or self.options.cef):
      log(f"CEF: up to date at {self.pinned} (Chrome stable is {pick['chrome']})")
      return None
    return f"{self.base} {self.version} {self.config['cef_config']}"

  def describe(self):
    self.section.add(f"CEF {code(self.pinned)} → {code(self.version)}; Chrome stable is {self.pick['chrome']}")
    if self.pick["match"] == "behind":
      self.section.add("CEF has no build for that Chrome milestone yet")

  def failing_patches(self, worktree):
    """Checks our CEF patches against the new CEF, without Chromium's source."""
    commit = re.search(r"\+g([0-9a-f]+)\+chromium-\d+\.\d+\.(\d+)\.", self.version)
    repo = STATE / "cef.git"
    if not repo.exists():
      git("init", "-q", "--bare", repo, cwd=STATE)
      git("remote", "add", "origin", self.config["cef_url"], cwd=repo)
    git("fetch", "-q", "--no-tags", "--filter=blob:none", "origin", f"+refs/heads/{commit[2]}:refs/heads/{commit[2]}",
        cwd=repo)
    patches = sorted((worktree / CEF_DIR / "patches").glob("*.diff"))
    failures = []
    with tempfile.TemporaryDirectory(dir=STATE) as tmp:
      checkout = Path(tmp) / "cef"
      git("worktree", "add", "-q", "--detach", checkout, commit[1], cwd=repo)
      try:
        for patch in patches:
          result = git("apply", patch, cwd=checkout, check=False)
          if result.returncode != 0:
            failures.append((patch.name, [l for l in result.stderr.splitlines() if l.startswith("error:")]))
      finally:
        git("worktree", "remove", "--force", checkout, cwd=repo)
    return len(patches), failures

  def report_patches(self, worktree):
    """Returns whether CEF can be rebuilt with our patches."""
    count, failures = self.failing_patches(worktree)
    if not count:
      self.section.add("No CEF patches on this branch; stock CEF is all it needs")
      return False
    if failures:
      self.section.add(f"{len(failures)} of {count} CEF patches do not apply to the new CEF",
                       [f"{code(name)}: {'; '.join(messages)}" for name, messages in failures])
      self.patch_failures = [name for name, _ in failures]
      return False
    self.section.add(f"All {count} CEF patches apply to the new CEF. Their changes to Chromium itself are checked "
                     "when it is rebuilt")
    return True

  def dry_run(self):
    self.describe()
    self.report_patches(REPO)

  def commit_pins(self):
    """Commits engines.json. One commit per update, so the patched pin joins the first."""
    if out("status", "--porcelain", "--", "engines.json", cwd=self.worktree):
      amend = ["--amend"] if out("rev-parse", "HEAD", cwd=self.worktree) != self.base else []
      git("commit", "-q", *amend, "-m", self.title(), "--", "engines.json", cwd=self.worktree)

  def update(self):
    self.describe()
    self.patch_failures = []
    self.open_worktree(f"{self.version.split('+')[0]}-on-{self.base[:8]}")
    if json.loads((self.worktree / "engines.json").read_text())["cef"]["version"] != self.version:
      _, path = self.builder.logged("engines-bump", ["node", "scripts/bump-engines.mjs", "--cef", self.version],
                                    cwd=self.worktree)
      if json.loads((self.worktree / "engines.json").read_text())["cef"]["version"] != self.version:
        raise RuntimeError(f"engines:bump did not pin {self.version}; see {path}")
      self.commit_pins()
    self.branch_line()
    applies = self.report_patches(self.worktree)
    if self.options.no_build:
      return
    # Stock CEF first: it takes minutes, and a security update can ship with it
    # while the rebuild runs or a patch is being fixed.
    tree = self.tree()
    self.reuse_download(tree)
    self.prepare(tree, self.worktree, {"DHYANA_STOCK_CEF": "1"})
    self.check_patches(tree, self.worktree)
    self.build(tree, self.worktree)
    self.test(tree, self.worktree)
    if self.patch_failures:
      raise Attention("patches", f"stock CEF {self.version.split('+')[0]} is ready, but {len(self.patch_failures)} "
                                 "CEF patches need work")
    if not applies:
      return
    if self.options.no_cef_build:
      raise Deferred("stock CEF is ready; the patched CEF was not rebuilt (--no-cef-build)")
    archive = self.rebuild_cef()
    self.prepare(tree, self.worktree, {"DHYANA_ENGINE_ARCHIVES": str(CEF_ARCHIVES)})
    self.build(tree, self.worktree)
    self.test(tree, self.worktree)
    self.section.add(f"The patched CEF is {code(str(archive))}. Builds look for it in "
                     f"{code('~/.local/share/dhyana/engine-archives')}, so copy it there on each machine that builds")

  def reuse_download(self, tree):
    """engines:bump has just downloaded the archive; don't fetch it again."""
    cache = self.worktree / "engine-deps/.cache"
    tree.create(self.worktree)
    if cache.is_dir():
      (tree.path / "engine-deps/.cache").mkdir(parents=True, exist_ok=True)
      for archive in cache.glob("*_linux64_*"):
        run(["cp", "--reflink=auto", archive, tree.path / "engine-deps/.cache"])
      shutil.rmtree(cache)

  def rebuild_cef(self):
    """Builds the patched CEF with scripts/build-patched-cef.sh. Returns the archive."""
    self.prepare_cef_source()
    env = {
        "DHYANA_CEF_SRC": str(CEF_SRC),
        "DHYANA_CEF_CONFIG": self.config["cef_config"],
        "DHYANA_CEF_JOBS": str(self.config["cef_jobs"]),
        "DHYANA_ENGINE_ARCHIVES": str(CEF_ARCHIVES),
    }
    for step in ("download", "patch", "build", "pack", "pin"):
      if step == "build":
        self.builder.wait("the CEF build", cef_builds)
      status, path = self.builder.logged(f"cef-{step}", ["bash", "scripts/build-patched-cef.sh", step],
                                         cwd=self.worktree, env=env)
      if status != 0:
        tail = [code(l[:300]) for l in path.read_text(errors="replace").splitlines()
                if re.search(r"error|FAILED|does not apply|!!!!", l, re.I)][-12:]
        self.section.add(f"Rebuilding CEF failed at {code(step)} ({code(str(path))})", tail)
        if step == "download":
          raise Deferred("the CEF and Chromium download failed")
        raise Attention("patches" if step == "patch" else "build",
                        f"stock CEF {self.version.split('+')[0]} is ready, but rebuilding the patched one fails at {step}")
    self.commit_pins()
    pin = json.loads((self.worktree / "engines.json").read_text())["cef"]["patched"]["platforms"]["linux64"]
    self.section.add(f"Rebuilt CEF from source with our patches ({self.config['cef_config']} configuration)")
    return CEF_ARCHIVES / pin["file"]

  def prepare_cef_source(self):
    """Makes the updater's own Chromium checkout ready for the rebuild script."""
    free = shutil.disk_usage(STATE).free / 1e9
    if free < self.config["cef_min_free_gb"]:
      raise Deferred(f"stock CEF is ready, but the rebuild needs {self.config['cef_min_free_gb']} GB free "
                     f"and there are {free:.0f}")
    seed = self.config["cef_seed"] and Path(self.config["cef_seed"]).expanduser()
    if not CEF_SRC.exists() and seed and seed.exists():
      self.builder.wait(f"copying {seed}", cef_builds)
      log(f"reflink copy of {seed}")
      tmp = STATE / "cef-src.tmp"
      shutil.rmtree(tmp, ignore_errors=True)
      run(["cp", "-a", "--reflink=always", seed, tmp])
      tmp.rename(CEF_SRC)
    # The script can't move a checkout to another version or other patches, and
    # automate-git would download Chromium again anyway. Start over then.
    chromium = CEF_SRC / "chromium_git/chromium"
    stamp = CEF_SRC / ".dhyana-update-source"
    want = self.version + " " + patches_hash(self.worktree)
    have = stamp.read_text() if stamp.exists() else self.source_state(chromium / "src")
    if (chromium / "src").exists() and have != want:
      log(f"the Chromium checkout is for {have or 'something else'}; replacing it")
      shutil.rmtree(chromium / "src")
      (chromium / ".gclient").unlink(missing_ok=True)
    CEF_SRC.mkdir(parents=True, exist_ok=True)
    stamp.write_text(want)

  def source_state(self, src):
    """The stamp a copied checkout would have, or None if it isn't exactly ours."""
    cef = src / "cef"
    commit = re.search(r"\+g([0-9a-f]+)\+chromium-(.+)$", self.version)
    if not cef.exists() or not out("rev-parse", "HEAD", cwd=cef).startswith(commit[1]):
      return None
    version = dict(l.split("=") for l in (src / "chrome/VERSION").read_text().split())
    if ".".join(version[k] for k in ("MAJOR", "MINOR", "BUILD", "PATCH")) != commit[2]:
      return None
    for patch in (self.worktree / CEF_DIR / "patches").glob("*.diff"):
      if git("apply", "--check", "-R", patch, cwd=cef, check=False).returncode != 0:
        return None
    return self.version + " " + patches_hash(self.worktree)


def patches_hash(worktree):
  digest = hashlib.sha256()
  for patch in sorted((worktree / CEF_DIR / "patches").glob("*.diff")):
    digest.update(patch.read_bytes())
  return digest.hexdigest()[:12]


def cef_builds():
  """Chromium builds other than ours; two at once don't fit in memory."""
  found = []
  for proc in Path("/proc").glob("[0-9]*"):
    try:
      name = (proc / "comm").read_text().strip()
      cwd = os.readlink(proc / "cwd")
    except OSError:
      continue
    if name in ("ninja", "siso") and not cwd.startswith(str(CEF_SRC)):
      found.append(f"{name} in {cwd}")
  return found


# ----------------------------------- main -------------------------------------


def parse_args():
  parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
  parser.add_argument("side", nargs="?", choices=["all", "zen", "cef"], default="all")
  parser.add_argument("--dry-run", action="store_true",
                      help="trial merge and patch checks only")
  parser.add_argument("--status", action="store_true", help="print the last report and exit")
  parser.add_argument("--force", action="store_true", help="retry an update that was already reported")
  parser.add_argument("--fresh", action="store_true", help="start from new build trees")
  parser.add_argument("--no-build", action="store_true", help="make the branch, don't build or test")
  parser.add_argument("--no-cef-build", action="store_true",
                      help="build and test with stock CEF, don't rebuild the patched one")
  parser.add_argument("--push", action="store_true",
                      help="push the update branch if it is ready. This publishes everything the base branch "
                           "contains, also what was never pushed before")
  parser.add_argument("--pr", action="store_true", help="--push, and open a pull request")
  parser.add_argument("--queue", action="store_true",
                      help="join dhyana-build's queue at once instead of waiting until the host is idle")
  parser.add_argument("--max-wait", type=float, default=6, metavar="HOURS",
                      help="how long to wait for an idle host before giving up until next time (6)")
  parser.add_argument("--tests", action="append", metavar="GROUP",
                      help="run only these: a directory in src/zen/tests, or --tests=--gtest (repeatable)")
  parser.add_argument("--zen-release", metavar="TAG", help="take this Zen release instead of the newest")
  parser.add_argument("--cef", metavar="VERSION", help="take this CEF release instead of the newest, also an older one")
  for key, value in DEFAULTS.items():
    parser.add_argument(f"--set-{key.replace('_', '-')}", dest=f"set_{key}", type=type(value), metavar="VALUE",
                        help=f"change and remember the setting (default: {value or 'none'})")
  return parser.parse_args()


def origin_url():
  """Our GitHub repository, as the nearest clone knows it."""
  for clone in (REPO, Path(__file__).resolve().parent, BASE_TREE):
    if clone.exists():
      result = git("remote", "get-url", "origin", cwd=clone, check=False)
      if result.returncode == 0:
        return result.stdout.strip()
  raise RuntimeError("no clone here has an origin remote")


def open_repo(config):
  """Fetches the base branch into the updater's clone and checks it out there."""
  if not REPO.exists():
    log(f"cloning {config['origin']}")
    # The history is large, and dhyana-base next door has nearly all of it.
    run(["git", "clone", "-q", "--single-branch", "--no-tags", "--reference-if-able", BASE_TREE, "--dissociate",
         config["origin"], REPO])
  on_origin = f"refs/heads/{config['base']}"
  if git("ls-remote", "--exit-code", config["origin"], on_origin, check=False).returncode == 0:
    git("fetch", "-q", "--no-tags", config["origin"], f"+{on_origin}:refs/remotes/origin/{config['base']}")
  for ref in (f"refs/remotes/origin/{config['base']}", f"refs/heads/{config['base']}"):
    result = git("rev-parse", "-q", "--verify", ref, check=False)
    if result.returncode == 0:
      base = result.stdout.strip()
      break
  else:
    raise RuntimeError(f"no branch {config['base']} on origin or in {REPO}")
  # The timer runs the updater from here, so don't check out a base without it.
  if show(base, "scripts/dhyana-update.py") is not None and out("rev-parse", "HEAD") != base:
    git("checkout", "-q", "--detach", base)
  return base


def main():
  options = parse_args()
  if options.status:
    latest = REPORTS / "latest.md"
    print(latest.read_text() if latest.exists() else "No report yet.")
    return 0
  STATE.mkdir(parents=True, exist_ok=True)
  lock = open(STATE / "lock", "w")
  try:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
  except BlockingIOError:
    log("another dhyana-update is running")
    return 0
  # Low priority for everything started from here, dhyana-build included.
  os.nice(19 - os.nice(0))
  subprocess.run(["ionice", "-c3", "-p", str(os.getpid())], check=False)

  config_path = STATE / "config.json"
  saved = json.loads(config_path.read_text()) if config_path.exists() else {}
  changes = {k: getattr(options, f"set_{k}") for k in DEFAULTS if getattr(options, f"set_{k}") is not None}
  if changes:
    saved.update(changes)
    config_path.write_text(json.dumps(saved, indent=2) + "\n")
  config = {**DEFAULTS, **saved, "origin": origin_url()}
  state_path = STATE / "state.json"
  state = json.loads(state_path.read_text()) if state_path.exists() else {}

  base = open_repo(config)
  stamp = f"{datetime.datetime.now():%Y%m%d-%H%M%S}"
  report = Report(stamp)
  logs = STATE / "logs" / stamp
  logs.mkdir(parents=True)
  builder = Builder(options, logs)
  result = 0
  for kind in (Zen, Cef):
    if options.side not in ("all", kind.name):
      continue
    side = kind(options, config, state, report, builder, base)
    try:
      if side.go() not in ("current", "ready"):
        result = max(result, 1)
    except Deferred as deferred:
      side.section.headline(f"Not finished, will try again: {deferred}")
      result = 2
    except Exception as error:  # one side failing must not stop the other
      traceback.print_exc()
      side.section = side.section or report.side(side.heading())
      side.section.headline(f"The updater failed, will try again: {str(error).splitlines()[0]}")
      result = 2
    finally:
      if not options.dry_run:
        state_path.write_text(json.dumps(state, indent=2) + "\n")
  if not any(logs.iterdir()):
    logs.rmdir()
  if report.sections:
    log(f"report: {report.path}")
    print(f"\n{report.path.read_text()}")
  return result


if __name__ == "__main__":
  sys.exit(main())
