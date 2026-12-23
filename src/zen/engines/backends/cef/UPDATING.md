# Updating Dhanya: the Blink engine (CEF) and the Zen base

Dhanya has two moving parts upstream:

- **CEF**, the Blink engine. A new build comes with every Chrome stable
  release, about weekly with the security fixes.
- **Zen**, the browser Dhanya is forked from. Zen moves the Firefox base
  itself through its `surfer.json`.

Each update is one command plus a build.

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

Then `npm run download:engines` unpacks the new CEF into `engine-deps/`.
It also makes the next build reconfigure, which is when the wrapper's source
list is reread from the new distribution's `libcef_dll/CMakeLists.txt`.

Nothing else needs editing. `engines.json` is the only file in the repo with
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
  same CEF version and is in `$DHANYA_ENGINE_ARCHIVES` (default
  `~/.local/share/dhanya/engine-archives`), or has a `url` in `engines.json`.
  Otherwise it warns and takes stock CEF, which works without those two
  features. `DHANYA_STOCK_CEF=1` forces stock.
- **Security updates don't wait for the patched build:** after `engines:bump` the
  patched entry is for the old version and is ignored until you rebuild.

After a bump, on a machine with about 200 GB free and 32 GB of RAM:

```bash
npm run engines:build-patched
```

That makes the **dev** configuration: no ThinLTO or PGO, quicker to build but
slower than stock CEF, so it must not ship. For a release, build the other one:

```bash
DHANYA_CEF_CONFIG=release npm run engines:build-patched
```

It uses the flags of CEF's own Linux x64 builds plus H.264/AAC
(`patches/gn-env-release.sh` lists the differences), in its own output
directory, so the two don't disturb each other. `pin` records which one
`engines.json` points at (`cef.patched.config`), and `download:engines` warns
about a dev one.

Set `DHANYA_CEF_SRC` to keep the sources somewhere other than
`~/dhanya-cef-src`. The first build takes hours. After editing a patch,
`-- patch build pack pin` is enough, but revert the old version of the patch
in the CEF checkout first.

The download step can't move an existing Chromium checkout to another CEF
version (`automate-git.py` stops with "Current Chromium checkout ... is
incorrect"). Delete `chromium_git/chromium/src` and `chromium_git/chromium/.gclient`
first, or use a new `DHANYA_CEF_SRC`.

If a patch no longer applies, fix it in the CEF checkout
(`chromium_git/chromium/src/cef`) and write it back with
`git diff HEAD -- <its files>`. The Chromium part of the device patch is
`patch/patches/chrome_browser_device_chooser.patch`, which CEF's
`tools/patcher.py --resave` can refresh.

## Zen base: `npm run update:upstream`

```bash
npm run update:upstream
```

`scripts/dhanya-update-upstream.sh`:

1. Refuses to run with uncommitted tracked changes.
2. Adds the `upstream` remote (`https://github.com/zen-browser/desktop.git`)
   if it's missing, and fetches `dev`.
3. Merges `upstream/dev` into the current branch.
4. On conflicts it lists them and flags the files that carry Dhanya changes
   (`DHANYA`), then stops for you to resolve them.
5. Tells you what to run next. If Zen moved the Firefox base (`surfer.json`),
   that is `npm run download`, `npm run import`, `npm run build`. Otherwise
   it's `npm run import` and `npm run build`.

It never pushes.

### Keeping upstream merges clean

Dhanya's changes are laid out so Zen merges rarely conflict:

- **New files over edits.** Dhanya code lives in its own files:
  `engines.json`, `scripts/*engines*.mjs`, `scripts/dhanya-update-upstream.sh`,
  `src/zen/engines/**`.
- **Edits to Zen's files are appended blocks** marked `# dhanya` …
  `# dhanya end`, never changes in Zen's own lines:
  - `src/zen/moz.configure`: one `include()` of
    `src/zen/engines/backends/cef/moz.configure`.
  - `configs/linux/mozconfig`: `--enable-zen-engine-blink`.
  - `.gitignore`: `engine-deps/`.
- **`package.json`** can't hold comments. Dhanya's scripts are the first
  entries of `"scripts"` (`postdownload`, `download:engines`, `engines:bump`,
  `update:upstream`), added without touching Zen's lines. `postdownload` is
  how `npm run download` fetches CEF after surfer's download, without
  changing Zen's `download` script.
- Code identifiers keep Zen's naming (`ZenCefRuntime`, `ZEN_ENGINE_BLINK`,
  `src/zen/`) for the same reason.

If a conflict does show up in a `# dhanya` block, keep both sides: Zen's
change and the Dhanya block after it.

## Both at once

Merge Zen first, then bump CEF, then build once:

```bash
npm run update:upstream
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
