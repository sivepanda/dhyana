# Packaging Dhyana's Blink (CEF) engine

Built only with `--enable-zen-engine-blink` (on in `configs/linux/mozconfig`).
The CEF minimal distribution pinned in `engines.json` is fetched into
`engine-deps/cef/<platform>/` by `npm run download`
(`scripts/fetch-engines.mjs`); configure finds it there or at
`--with-zen-cef-dir`.

## What the build produces

Everything the Blink engine needs is staged in one directory,
`dist/bin/engines/blink/`, which keeps the engine a self-contained "Blink
engine component" that can later move to a separate download (see the spec's
"Build and packaging" section).

| File | From | Notes |
|---|---|---|
| `libdhyanacef.so` | `shim/` | Our CEF glue. Links `libcef.so` and `libcef_dll_wrapper`. dlopened by libxul (`ZenCefRuntime`) on the first Blink tab. |
| `dhyana-cef-host` | `host/` | CEF's browser process. Gecko spawns it on the first Blink tab and talks to it over a socket (`HOST_PROTOCOL.md`). Links libcef and glibc only (no libxul, mozglue or mozjemalloc); EGL and GBM are dlopened for the dmabuf path. |
| `dhyana-cef-helper` | `helper/` | `browser_subprocess_path`: zygote, renderer, GPU, utility processes. RUNPATH `$ORIGIN`. |
| `libcef.so` | CEF `Release/` | ~1.4 GiB unstripped in the dist; strip for release (see below). |
| `chrome-sandbox` | CEF `Release/` | setuid sandbox fallback, see Sandbox. |
| `libvk_swiftshader.so`, `libvulkan.so.1`, `vk_swiftshader_icd.json` | CEF `Release/` | Software GL/Vulkan fallback for the GPU process. |
| `v8_context_snapshot.bin` | CEF `Release/` | Must sit next to `libcef.so`. |
| `icudtl.dat`, `resources.pak`, `chrome_100_percent.pak`, `chrome_200_percent.pak` | CEF `Resources/` | `resources_dir_path` points here. |
| `dictionaries/` | `dictionaries/` here | Spelling dictionaries for en-US and en-GB from Chromium's `third_party/hunspell_dictionaries`, with their licences. The host copies the one it needs into the profile, because Chromium would otherwise download it from Google. |
| `locales/*.pak` | CEF `Resources/locales/` | `locales_dir_path` points here. Could be trimmed to Dhyana's shipped locales plus `en-US`. |

libxul itself has no `DT_NEEDED` on `libcef.so`, so Gecko content processes
never map it. A build or install without these files still runs; the Blink
backend just reports itself unavailable (`ZenCefRuntime::IsAvailable()`).

The staged files are globbed from the distribution (`Release/*`,
`Resources/*.pak|*.dat`, `Resources/locales/*.pak`). Configure reads the
wrapper's source list from the distribution's `libcef_dll/CMakeLists.txt`
(`moz.configure` here). A CEF bump is therefore a change to `engines.json`
alone; see `UPDATING.md`.

## What packaging still has to do (files this session does not own)

1. **Installer manifest (done).** `src/browser/installer/package-manifest-in.patch`
   appends a `; dhyana` block at the end of `browser/installer/package-manifest.in`:

   ```
   #ifdef ZEN_ENGINE_BLINK
   @BINPATH@/engines/blink/*
   #endif
   ```

   mozpack's `*` matches subdirectories too, so `locales/` is included; a
   second `engines/blink/locales/*` line fails with "already added".

   The host's test client is staged in `dist/dhyana-tests/`, outside
   `dist/bin`, so it never ships.
2. **Stripping.** `libcef.so` arrives with debug info (1.49 GB unstripped). The
   `--enable-install-strip` step in release mozconfigs only strips files that
   mozpack treats as executables it built. Make sure `libcef.so`,
   `libvk_swiftshader.so` and `libvulkan.so.1` are run through
   `strip --strip-debug` in packaging, or upload their symbols to the crash
   symbol server first and then strip.
3. **Sandbox.** Chromium prefers the user-namespace sandbox. Where unprivileged
   user namespaces are disabled (some distros, AppArmor
   `apparmor_restrict_unprivileged_userns=1` on Ubuntu 24.04+), it needs
   `chrome-sandbox` owned by root with mode `4755`. Tarball installs can't set
   that, so document the requirement; distro packages (deb/rpm/AUR) should set
   it in their install step. Never fall back to `--no-sandbox`: the shim
   strips that switch and `command_line_args_disabled` is set.
4. **Flatpak.** The namespace sandbox does not work inside Flatpak. Other
   Chromium-based Flatpaks use `zypak` to redirect the zygote through
   `flatpak-spawn`. That means wrapping `dhyana-cef-helper` with
   `zypak-helper` and adding the zypak BaseApp to the manifest. Device access
   (WebUSB/HID/serial) also needs `--device=all`.
5. **Licences.** Ship CEF's `LICENSE.txt` and `CREDITS.html` (Chromium third
   party notices, from the distribution root) next to the engine, and teach
   `surfer license-check` to accept the BSD licence for them. The spelling
   dictionaries are done: they come from SCOWL, under permissive licences that
   ask for their notices to be passed on. `dictionaries/README_en_*.txt` has
   them and ships next to the files. Most of Chromium's other dictionaries are
   under the GPL, LGPL or MPL: check before adding one.
6. **Symbols / crash reports.** CEF crashes are not reported through Gecko's
   crash reporter. If we want them, use CEF's `crash_reporter.cfg` support
   (separate work).
7. **Size** (CEF 158.0.7, linux64). The unpacked distribution is 1.6 GiB,
   mostly the unstripped `libcef.so` (1.49 GB). With `strip --strip-debug`:
   `libcef.so` is 483 MB, and the whole `engines/blink/` directory is 591 MB
   unpacked and 141 MB as tar.xz (`-6`). The locales are 52 MB of that. Our
   own `libdhyanacef.so` and `dhyana-cef-helper` each carry the wrapper:
   about 1.7 MB each in an -O1 build without debug info, 5.3 MB for the shim
   in a Gecko dev build (line tables).

## Runtime layout and profile data

- `root_cache_path` (= global `cache_path`): `<profile>/engines/blink/`,
  created with mode 0700. Per-container request contexts will be
  `ctx-<userContextId>/` below it (CefBackend, not done here).
- CEF's log: `<profile>/engines/blink/cef.log`, warnings and up.

## Known runtime caveats

- **Blocker: libcef cannot run inside the Gecko parent process as built.**
  Under mozjemalloc (every normal Dhyana build, `MOZ_MEMORY`), `CefInitialize`
  aborts with `free(): invalid size` in Chromium's bundled fontconfig
  (`fcxml.c:1545`, freeing a `realpath()` result). libcef's allocator shim
  sends memory it doesn't own to glibc (`__libc_free`), but glibc functions
  return memory from the process `malloc`, which is jemalloc. Forwarding
  libcef's `__libc_malloc/calloc/realloc/memalign/free` imports to the process
  allocator with a preload gets further. It then crashes in
  `malloc_usable_size`, which Chromium resolves with
  `dlopen("libc.so.6")` + `dlsym`, so it can't be interposed. The same abort
  reproduces outside Gecko with any non-glibc `malloc` in `LD_PRELOAD`.
  `ZenCefRuntime::CanRunInProcess()` therefore refuses to start CEF in
  mozjemalloc builds. Options: host CEF's browser process out of process
  (which the spec's crash-isolation rule needs anyway), build Dhyana with
  `--disable-jemalloc`, or build CEF from source with
  `use_allocator_shim=false`.

- `libcef.so` has `DT_NEEDED` entries on the **system** `libnss3.so`,
  `libnssutil3.so`, `libsmime3.so` and `libnspr4.so`. Inside the Gecko parent
  process these resolve by SONAME to the copies Gecko already loaded from
  `dist/bin`, so Chromium runs on Gecko's bundled NSS, and both engines share
  one NSS instance in the process. This needs checking against NSS
  initialization in both engines (Chromium uses NSS for client certificates
  and the user's `~/.pki/nssdb`). It is the main risk of running CEF in
  process.
- CEF can be initialized only once per process. After `Shutdown()` the Blink
  engine stays off until Dhyana restarts.
