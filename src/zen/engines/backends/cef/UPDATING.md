# Updating Dhyana: the Blink engine (CEF) and the Zen base

Dhyana has two moving parts upstream:

- **CEF**, the Blink engine. A new build comes with every Chrome stable
  release, about weekly with the security fixes.
- **Zen**, the browser Dhyana is forked from. Zen moves the Firefox base
  itself through its `surfer.json`.

Each update is one command plus a build. On the build host, one command does
both sides without anyone there, builds and tests included.

## Unattended updates: `scripts/dhyana-update.py`

```bash
npm run update:auto
```

Run it on terra. For each side it:

1. **Checks** for a new Zen release (published, not a prerelease) and for a new
   stable CEF. With nothing new it stops within seconds.
2. **Makes a branch** in its own clone, `~/files/dev/projects/dhyana-update/repo`:
   `update/zen-<release>-on-<base commit>` or `update/cef-<version>-on-<base commit>`.
   It never touches another working tree, `dhyana-base` or anyone's build tree.
3. **Checks the patches**, all of them, and lists every one that fails.
4. **Builds and tests** through `dhyana-build`, in the trees `upd-zen` and `upd-cef`.
   Tests that fail are run again, and then without the update (tree
   `upd-base`), so the report separates new failures from flaky and old ones.
5. **Reports** in `~/files/dev/projects/dhyana-update/reports/latest.md`; `--status`
   prints it. It has the new commits, failing patches and their files, build and
   test results, and the `git fetch` line that gets the branch.

Zen and CEF don't wait for each other's success: each has its own branch, tree
and result. An outcome is reported once, then left alone until upstream or the
base branch moves. `--force` retries it.

### What it does with each side

**Zen.** The newest release becomes one commit with one parent,
`chore(zen): update to <release>`; releases skipped on the way are listed in the
report. Zen's history never comes in, so `zen-base.json` records the last Zen
commit we took, and git merges against that one. The commit updates the file.
That is why a conflict you settled once doesn't return, as it would after
`git merge --squash`. Never edit the file by hand. Then Firefox, if Zen moved it: the new source is downloaded,
checked and put into the build tree, changing only the files that differ. A
`.patch` that both Zen and Dhyana changed is merged as Firefox source and
diffed again, because as text it conflicts on every shifted line number. Edits
that really overlap are reported as a conflict, with the code.

**CEF.** One commit, `build(cef): update to <version>`, with all its pins.
`engines:bump`, then a build with stock CEF, which is enough to ship a
security update. After that it rebuilds the patched CEF with
`build-patched-cef.sh` (release configuration, hours), pins it and tests again.
If a CEF patch doesn't apply, the stock result is still there and the report
names the patch and the files.

### When it reports a conflict

The update is left open in the worktree the report names. Resolve the files there
and `git add` them, then finish the commit and let it build and test:

```bash
git cherry-pick --continue
```

```bash
npm run update:auto -- zen --force
```

### Being a good neighbour

Everything runs at the lowest priority. Before each build or test it waits until
nobody uses or waits for the host; after 6 hours (`--max-wait`) it gives up until
next time. Once it has the build slot, others queue behind that one job. `--queue`
skips the waiting and takes a place in the queue.

### Options

- `zen` or `cef`: only that side.
- `--dry-run`: trial merge and patch checks, no build and no branch.
- `--push`: push a branch that is ready. `--pr`: also open a pull request. Off by
  default. **A push publishes everything the base branch contains**, also
  commits that were never pushed before.
- `--no-cef-build`: stop after the stock CEF.
- `--zen-release <tag>`, `--cef <version>`: take these instead of the newest.
- `--set-base <branch>`: which branch to update, remembered in `config.json`. It
  is `origin/<branch>`, or a branch in the updater's own clone if origin has none.
- `--help` has the rest.

The exit status is 0 for nothing new or ready, 1 if something needs a person, and
2 if the updater couldn't finish and will try again.

### Every night

The timer is not installed by default. This enables it, on terra:

```bash
systemctl --user link ~/files/dev/projects/dhyana-update/repo/scripts/systemd/dhyana-update.service && systemctl --user enable --now ~/files/dev/projects/dhyana-update/repo/scripts/systemd/dhyana-update.timer
```

It runs at 02:30 from the updater's clone, which follows the base branch, so
the updater updates itself too. To stop it:

```bash
systemctl --user disable --now dhyana-update.timer
```

The rest of this file is how to do each update by hand.

## CEF: `npm run engines:bump`

```bash
npm run engines:bump
```

```bash
npm run download:engines
```

```bash
npm run build
```

`engines:bump` (`scripts/bump-engines.mjs`):

1. Reads the current Chrome stable version for Linux (Google's
   versionhistory API) and the CEF build index on
   `cef-builds.spotifycdn.com`.
2. Picks the newest stable CEF minimal build for that exact Chromium. Failing
   that, it takes the same Chromium milestone. If CEF hasn't shipped the new
   milestone yet, it takes the newest CEF there is and prints a warning.
3. Downloads the linux64 and linuxarm64 archives, checks their size and the
   index's SHA-1, computes the SHA-256, and rewrites `engines.json`. It
   never moves to an older CEF unless you pass `--cef <version>`.
4. Prints the old and new CEF and Chromium versions and the new hashes.
5. Warns if the new Chromium wants newer spelling dictionaries than
   `dictionaries/` has. The version is part of the file name, and with an old
   name Chromium downloads the file from Google again. Take the new files from
   `third_party/hunspell_dictionaries` of that Chromium and change the names in
   `stage/moz.build`. The host test fails until then.

Then `npm run download:engines` unpacks the new CEF into `engine-deps/`.
It also makes the next build reconfigure, which is when the wrapper's source
list is reread from the new distribution's `libcef_dll/CMakeLists.txt`.

Nothing else needs editing, unless step 5 warned. `engines.json` is the only file in the repo with
CEF-version-specific content: no CEF version strings or file lists live in
`moz.build`, `moz.configure` or C++. Configure refuses to build if the
unpacked CEF doesn't match `engines.json`.

Commit `engines.json` once the build and the CEF gtest pass:

```bash
npm run test:gtest
```

Options:

- `npm run engines:bump -- --dry-run`: only show what it would pick.
- `npm run engines:bump -- --cef 158.0.7+g8900448+chromium-158.0.8127.108`:
  pin a specific build, also an older one.

The security policy (spec, "Update policy (Blink)") is to ship a CEF update
within 7 days of a Chrome stable security release, or 48 hours if the flaw is
exploited.

Things a CEF bump can still break (which is why the build and gtest run
before the commit): CEF API changes in the host (`host/`),
and the spike's ozone-wayland finding, worth retesting on each bump (see
`tools/engine-spikes/cef/REPORT.md`).

## Patched CEF: `npm run engines:build-patched`

The device pickers and docked DevTools need small patches to CEF
(`patches/README.md`), so CEF is built from source for them.

- **`engines.json`** keeps the stock build under `cef.platforms` and has the
  patched one under `cef.patched`.
- **`npm run download:engines`** takes the patched archive when it is for the
  same CEF version and is in `$DHYANA_ENGINE_ARCHIVES` (default
  `~/.local/share/dhyana/engine-archives`), or has a `url` in `engines.json`.
  Otherwise it warns and takes stock CEF, which works without those two
  features. `DHYANA_STOCK_CEF=1` forces stock.
- **Security updates don't wait for the patched build:** after `engines:bump` the
  patched entry is for the old version and is ignored until you rebuild.

After a bump, on a machine with about 200 GB free and 32 GB of RAM:

```bash
npm run engines:build-patched
```

That makes the **dev** configuration: no ThinLTO or PGO, quicker to build but
slower than stock CEF, so it must not ship. For a release, build the other one:

```bash
DHYANA_CEF_CONFIG=release npm run engines:build-patched
```

It uses the flags of CEF's own Linux x64 builds plus H.264/AAC
(`patches/gn-env-release.sh` lists the differences), in its own output
directory, so the two don't disturb each other. `pin` records which one
`engines.json` points at (`cef.patched.config`), and `download:engines` warns
about a dev one.

Set `DHYANA_CEF_SRC` to keep the sources somewhere other than
`~/dhyana-cef-src`. The first build takes hours. After editing a patch,
`-- patch build pack pin` is enough, but revert the old version of the patch
in the CEF checkout first.

The download step can't move an existing Chromium checkout to another CEF
version (`automate-git.py` stops with "Current Chromium checkout ... is
incorrect"). Delete `chromium_git/chromium/src` and `chromium_git/chromium/.gclient`
first, or use a new `DHYANA_CEF_SRC`.

If a patch no longer applies, fix it in the CEF checkout
(`chromium_git/chromium/src/cef`) and write it back with
`git diff HEAD -- <its files>`. The Chromium part of the device patch is
`patch/patches/chrome_browser_device_chooser.patch`, which CEF's
`tools/patcher.py --resave` can refresh.

## Zen base: `npm run update:auto -- zen --no-build`

Zen is always taken with the updater, also by hand. With `--no-build` it only
makes the commit, which works on any machine with a clone of this repository:

```bash
npm run update:auto -- zen --no-build
```

It clones into `~/files/dev/projects/dhyana-update`; `DHYANA_UPDATE_DIR` puts it
elsewhere. Don't use `git merge` or `git merge --squash` on Zen: the first brings
in its history, the second its old conflicts at every update. If Zen moved the
Firefox base (`surfer.json`), build with `npm run download`, `npm run import`,
`npm run build`, otherwise with the last two.

### Keeping upstream merges clean

Dhyana's changes are laid out so Zen merges rarely conflict:

- **New files over edits.** Dhyana code lives in its own files:
  `engines.json`, `scripts/*engines*.mjs`, `scripts/dhyana-update.py`, `zen-base.json`,
  `src/zen/engines/**`.
- **Edits to Zen's files are appended blocks** marked `# dhyana` …
  `# dhyana end`, never changes in Zen's own lines:
  - `src/zen/moz.configure`: one `include()` of
    `src/zen/engines/backends/cef/moz.configure`.
  - `configs/linux/mozconfig`: `--enable-zen-engine-blink`.
  - `.gitignore`: `engine-deps/`.
- **`package.json`** can't hold comments. Dhyana's scripts are the first
  entries of `"scripts"` (`postdownload`, `download:engines`, `engines:bump`,
  `update:auto`), added without touching Zen's lines. `postdownload` is
  how `npm run download` fetches CEF after surfer's download, without
  changing Zen's `download` script.
- Code identifiers keep Zen's naming (`ZenCefRuntime`, `ZEN_ENGINE_BLINK`,
  `src/zen/`) for the same reason.

If a conflict does show up in a `# dhyana` block, keep both sides: Zen's
change and the Dhyana block after it.

## Both at once

Merge Zen first, then bump CEF, then build once:

```bash
npm run update:auto -- zen --no-build
```

```bash
npm run engines:bump
```

```bash
npm run download
```

```bash
npm run import
```

```bash
npm run build
```
