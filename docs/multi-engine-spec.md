# Dhyana Multi-Engine Tabs - Specification

> Status: **Draft / proposal** · Product: **Dhyana** · Base: Zen (Firefox 162.0.1) · Target platform for v1: **Linux (Wayland + X11)**
>
> **Naming:** the browser is **Dhyana**. "Zen" in this document only means the upstream project Dhyana is forked from. Code identifiers (`Zen*` classes, `zen.*` prefs, `src/zen/`) keep Zen's prefixes for now, so upstream merges stay easy. Final names are undecided.

## Overview

Dhyana keeps the whole browser UI rendered by **Gecko**, exactly as in Zen, but lets individual tabs be backed by a different web engine:

| Engine | Backend | Role |
|---|---|---|
| **Gecko** | built-in `<browser>` | Default for everything |
| **Blink** | CEF (Chromium Embedded Framework), windowless / off-screen mode | Fallback for sites that need Chromium (device APIs, Chromium-only features) |
| **WebKit** | WPE WebKit | First prototype backend; then an optional developer feature ("approximate Safari") |

A tab's engine can be chosen per tab ("Reopen in Blink") or per site (routing rules). Engine tabs must behave like normal Dhyana tabs (the tab features inherited from Zen): sidebar, spaces, split view, glance, essentials, session restore.

### Goals

- A Blink tab is a **targeted fallback, not a Chrome replacement**. It covers what Gecko can't: WebUSB, WebHID, Web Serial, Web Bluetooth, File System Access, and Chromium-only sites.
- Engine tabs are first-class Dhyana tabs. No separate window, no visible seams.
- No pixel copies on the hot path in the final design. Frames reach WebRender as dmabufs.
- Keep upstream changes small. New code lives in `src/zen/engines/`, and edits to Firefox files are tiny `.patch` hooks, so rebases onto new Firefox versions stay cheap.
- Never ship a stale Blink engine (see [Security](#security)).
- **Baseline performance at least as good as Zen's, ideally a little better** (see [Performance baseline](#performance-baseline)). With no engine tabs open, Dhyana must be indistinguishable from Zen.

### Non-goals (v1)

- Chrome Web Store or extensions inside Blink tabs.
- Widevine/DRM in Blink tabs. Gecko tabs already handle DRM.
- Chrome Sync, Cast, or a browser-level Google account.
- Moving a live page between engines. Switching engines reloads the page.
- Windows and macOS. The architecture shouldn't rule them out, but v1 is Linux only.
- Accessibility parity for engine tabs. This is a known gap, tracked as a risk.

---

## Background: what a "tab" is in each engine

All three engines split a tab the same way: an object in the UI process controls a sandboxed renderer process, which sends finished frames back.

| | Gecko | Blink (CEF) | WebKit (WPE) |
|---|---|---|---|
| Object in the UI process | `<browser>`, `nsFrameLoader`, `BrowserParent`, `CanonicalBrowsingContext` | `CefBrowser` (wraps `WebContents`) | `WebKitWebView` (wraps `WebPageProxy`) |
| Where the page runs | content process (Fission) | renderer process | WebContent process |
| IPC | IPDL | Mojo | CoreIPC |
| Compositing | WebRender | Viz | WebKit compositor |
| What we receive | n/a | `OnAcceleratedPaint` (shared texture / dmabuf) or `OnPaint` (CPU buffer) | exported buffer (dmabuf) via the WPE platform API |

We can't connect at a lower level than each engine's **public embedding API**. Each renderer only talks to its own engine's UI-process code. Dhyana's job is to put a Gecko-side adapter in place of the engine's window and UI.

---

## Architecture

```
┌──────────────────────── Dhyana parent process (Gecko) ────────────────────────┐
│  Dhyana chrome (tabbrowser, spaces, split view, glance, …)                    │
│     │                                                                         │
│     ├── <browser>                 → nsFrameLoader → Gecko content process      │
│     └── <zen-engine-browser>      → ZenEngineView (JS)                         │
│              │                         │                                       │
│              │ frames (dmabuf)         │ nsIZenEngineBackend (XPCOM, C++)       │
│              ▼                         ▼                                       │
│        WebRender external image   ┌────────────┬─────────────┐                 │
│                                   │ CefBackend │ WpeBackend  │  MockBackend    │
│                                   └─────┬──────┴──────┬──────┘  (tests)        │
└─────────────────────────────────────────┼─────────────┼───────────────────────┘
                                          ▼             ▼
                              Chromium browser/GPU/   WPE WebContent /
                              renderer processes      network processes
```

### Source layout

Following the pattern of the existing `src/zen/boosts/` module (IDL, `components.conf`, a C++ backend running only in the main process, gtests):

```
src/zen/engines/
  moz.build
  jar.inc.mn
  components.conf                 # registers @mozilla.org/zen/engine-backend;1
  nsIZenEngineBackend.idl
  nsIZenEngineView.idl
  ZenEngineManager.sys.mjs        # engine registry, prefs, profile/data-dir mapping
  ZenEngineRouter.sys.mjs         # per-site rules, "Reopen in…" (alongside space-routing)
  ZenEngineBrowser.mjs            # <zen-engine-browser> custom element
  ZenEngineChoosers.mjs           # device chooser / permission UI
  ZenEngineAuthHandoff.sys.mjs    # sign-in handoff to Gecko
  backends/
    cef/   CefBackend.{h,cpp}  CefClientImpl.{h,cpp}  helper/ (dhyana-cef-helper binary)
    wpe/   WpeBackend.{h,cpp}
    mock/  MockBackend.{h,cpp}  # deterministic test backend, always built
  compositing/
    ZenEngineSurface.{h,cpp}      # dmabuf → WebRender external image
  gtest/
  tests/                          # browser mochitests against MockBackend
```

Add `"engines"` to `DIRS` in `src/zen/moz.build`.

### Expected upstream touchpoints (`.patch` files)

Keep these to a few lines each. Each one only calls into `src/zen/engines/`.

| File | Hook |
|---|---|
| `browser/components/tabbrowser/Tabbrowser.sys.mjs` (existing patch `Tabbrowser-sys-mjs.patch`) | In `addTab` and `createBrowser`, ask `ZenEngineRouter` which engine to use and create `<zen-engine-browser>` when it isn't Gecko. Goes right after the existing `gZenSpaceRoutingManager.onBeforeAddTab(...)` / `onAfterAddTab(...)` calls. |
| `browser/components/tabbrowser/AsyncTabSwitcher.sys.mjs` (existing patch) | Treat engine tabs as "layers ready" when their first frame arrives. |
| `browser/components/tabbrowser/TabUnloader.sys.mjs` (existing patch) | Let the unloader discard engine tabs too. |
| `browser/components/sessionstore/*` | Save and restore the `engine` attribute and the engine's history list. |
| `gfx/webrender_bindings/*` | Register an external image handler for engine surfaces, only if the existing video dmabuf path can't be reused as is (see [Open questions](#open-questions--risks)). |

---

## Interfaces

### Engine backend (XPCOM, implemented in C++)

```ts
type EngineId = "gecko" | "blink" | "webkit";

interface nsIZenEngineBackend {
  readonly id: EngineId;
  readonly version: string;            // e.g. Chromium "143.0.7499.40"
  readonly available: boolean;         // libraries present + not disabled by policy
  readonly stale: boolean;             // see Security: update policy

  init(profileDir: string): void;      // lazily, first engine tab only
  shutdown(): void;

  /** One data context per (container × private/non-private). */
  getContext(userContextId: number, isPrivate: boolean): nsIZenEngineContext;

  createView(ctx: nsIZenEngineContext, opts: ViewOptions): nsIZenEngineView;
}

interface nsIZenEngineContext {
  readonly dataDir: string | null;     // null when private (in-memory)
  importCookies(origin: string, cookies: nsICookie[]): Promise<void>;
  exportCookies(origin: string): Promise<nsICookie[]>;
  clearData(flags: number, origin?: string): Promise<void>;
}
```

### Engine view (one per engine tab)

```ts
interface nsIZenEngineView {
  // Navigation
  loadURI(uri: string, opts?: { referrer?: string; postData?: ArrayBuffer }): void;
  goBack(): void; goForward(): void; reload(bypassCache: boolean): void; stop(): void;
  readonly canGoBack: boolean; readonly canGoForward: boolean;
  readonly history: { entries: { url: string; title: string }[]; index: number };

  // State / rendering
  setSize(cssWidth: number, cssHeight: number, devicePixelRatio: number): void;
  setActive(active: boolean): void;      // maps to renderLayers / background throttling
  setZoom(level: number): void;
  setMuted(muted: boolean): void;

  // Input
  sendMouse(ev: EngineMouseEvent): void;
  sendWheel(ev: EngineWheelEvent): void;
  sendKey(ev: EngineKeyEvent): void;
  ime: { setComposition(text: string, cursor: number): void; commit(text: string): void; cancel(): void };
  setFocus(focused: boolean): void;

  // Features
  find(query: string, opts: { forward: boolean; matchCase: boolean; findNext: boolean }): void;
  stopFind(clearSelection: boolean): void;
  print(): void;
  openDevTools(): void;                  // CEF: separate DevTools window
  executeEditCommand(cmd: "copy" | "cut" | "paste" | "selectAll" | "undo" | "redo"): void;

  close(): void;

  delegate: nsIZenEngineViewDelegate;    // set by <zen-engine-browser>
}
```

### Callbacks from the engine (implemented in JS by `<zen-engine-browser>`)

```ts
interface nsIZenEngineViewDelegate {
  onFrame(surface: ZenEngineSurface): void;               // C++ only; JS sees "first-paint"
  onURLChanged(url: string, isSameDocument: boolean): void;
  onTitleChanged(title: string): void;
  onFaviconChanged(urls: string[]): void;
  onLoadingStateChanged(loading: boolean, canGoBack: boolean, canGoForward: boolean): void;
  onLoadProgress(progress: number): void;
  onLoadError(code: number, url: string, text: string): void;
  onCursorChanged(cursor: string): void;
  onTooltip(text: string | null): void;
  onStatusMessage(text: string | null): void;            // link-hover URL
  onFullscreenRequest(enter: boolean): void;
  onAudioStateChanged(playing: boolean): void;            // tab sound indicator

  // UI the engine needs from us. Return a Promise so Dhyana can show its own UI.
  onNewWindowRequest(req: NewWindowRequest): Promise<"tab" | "popup" | "deny">;
  onJSDialog(req: JSDialogRequest): Promise<{ ok: boolean; text?: string }>;
  onFileChooser(req: FileChooserRequest): Promise<string[] | null>;
  onPermissionRequest(req: PermissionRequest): Promise<"allow" | "deny">;
  onDeviceChooser(req: DeviceChooserRequest): Promise<string | null>;  // device id
  onContextMenu(req: ContextMenuRequest): void;
  onDownload(req: DownloadRequest): Promise<{ path: string } | null>;
  onAuthNavigation(req: AuthNavigationRequest): Promise<"handoff" | "allow">;
}
```

### `<zen-engine-browser>` element

A separate custom element, not a modified `<browser>`. It implements **the subset of the `MozBrowser` API that tabbrowser and the code inherited from Zen actually use**, so most code works without changes:

- Properties: `currentURI`, `contentTitle`, `documentURI`, `canGoBack`, `canGoForward`, `webProgress` (shim), `permanentKey`, `isRemoteBrowser = true`, `docShellIsActive` / `renderLayers`, `fullZoom`, `audioMuted`, `userContextId`.
- Methods: `loadURI`, `fixupAndLoadURIString`, `goBack`, `goForward`, `reload`, `reloadWithFlags`, `stop`, `focus`, `mute`, `unmute`, `addProgressListener` / `removeProgressListener`.
- An attribute `engine="blink|webkit"`, so CSS and mods can style engine tabs.
- **`browsingContext` is `null`.** That's the biggest compatibility hazard: tabbrowser, actors, sessionstore and permissions code often assume it exists. Milestone M3 includes an audit (grep `browsingContext` in `Tabbrowser.sys.mjs`, `src/zen/**`, `sessionstore`) and adds guards in our existing patches.

---

## Rendering path

### Final design: zero copy

1. The engine renders into a GPU buffer and hands over a **dmabuf** (CEF `OnAcceleratedPaint`, or a buffer exported through WPE).
2. `ZenEngineSurface` wraps it the way Gecko wraps hardware-decoded video frames on Linux (`DMABufSurface`), and registers it with WebRender as an **external image**.
3. `<zen-engine-browser>` is drawn as an image layer that shows that surface, so WebRender composites it alongside the browser UI (rounded corners, split-view gaps, glance animations all keep working).
4. Use a double or triple buffer queue. Release a buffer back to the engine only after WebRender has finished with it.

### First milestone: copy through shared memory

CEF `OnPaint` / WPE in software mode → upload into an image surface. This is slow, but it unblocks everything else, and the mock backend uses it too.

### Later optimization: Wayland native layers

When Firefox's native-compositor path for Wayland is enabled, hand the dmabuf straight to a `wl_subsurface`, so the system compositor stacks it without WebRender touching the pixels. This is optional; check how mature that path is in Firefox 162 first.

### Sizing and scaling

CSS size × device pixel ratio → `setSize`. Fractional scaling on Wayland must match what Gecko uses, otherwise the page looks blurry.

---

## Input path

- `<zen-engine-browser>` captures DOM events (mouse, wheel, key, touch, drag) and translates them to engine events using **its own element coordinates**, scaled by DPR.
- **Keyboard:** Zen and Firefox shortcuts are handled first (`Ctrl+T`, `Ctrl+L`, Zen's keyboard shortcuts in `src/zen/kbs/`). Keys not used by the browser go to the engine. Respect `preventDefault` semantics: pages may grab some keys, browser-reserved ones (like `Ctrl+W`) never go to the page.
- **IME:** use Gecko's `TextEventDispatcher` / `nsIWidget` IME state; forward composition events to `view.ime`, and send caret bounds back so the candidate window is positioned correctly.
- **Clipboard / drag and drop:** go through Gecko's widget layer, so the Wayland clipboard keeps working.
- **Cursor and tooltips:** from delegate callbacks onto the element.

---

## Process and threading model

- **WPE:** uses a GLib main loop. Gecko on Linux already runs one (GTK), so WPE fits in on the main thread with no extra pump.
- **CEF:** CEF's browser process runs in its own executable, `dhyana-cef-host`, never inside Gecko. Two reasons:
  - libcef's allocator shim crashes when it shares a process with mozjemalloc. The M3 spike found this.
  - The crash-isolation rule requires that a CEF crash leaves Gecko running.

  Gecko starts the host on the first Blink tab. They talk over one `SOCK_SEQPACKET` socket, and frames travel as memfd or dmabuf fds sent with `SCM_RIGHTS`. The host runs CEF's own message loop, and Gecko never blocks on it. The protocol is in `src/zen/engines/backends/cef/HOST_PROTOCOL.md`. (The earlier plan ran CEF in-process with `external_message_pump`; that plan is dropped.)
- **CEF subprocesses:** ship a small `dhyana-cef-helper` executable, set as `browser_subprocess_path`. Keep CEF's own sandbox enabled. CEF's renderer processes are separate from Gecko's sandboxed content processes.
- **Lazy start:** no engine is initialized until the first tab that uses it. Shut an engine down when its last tab closes, after a grace period (pref).

---

## Profiles, containers and storage

| Dhyana concept | Blink | WebKit |
|---|---|---|
| Profile | `<profile>/engines/blink/` (`CefRequestContext` `cache_path`) | `<profile>/engines/webkit/` (`WebKitNetworkSession`) |
| Container (`userContextId`) | one `CefRequestContext` per container, subfolder `ctx-<id>/` | one `WebKitNetworkSession` per container |
| Private window | in-memory `CefRequestContext` | ephemeral `WebKitNetworkSession` |
| "Clear data" / forget site | `ZenEngineContext.clearData` is called from Zen's existing site-data UI | same |

**Cookie copy (optional, per site):** when a tab is switched to another engine, `ZenEngineRouter` can copy that site's cookies from the old engine to the new one. The default is to ask once per site. Never copy cookies for `accounts.google.com` or other identity providers automatically (see [Sign-in](#sign-in)).

---

## Routing

`ZenEngineRouter.sys.mjs`, placed next to `src/zen/space-routing/`:

- **Rules:** `{ match: "https://*.qmk.fm/*" | origin | regex, engine: EngineId }`, stored in `<profile>/zen-engine-routing.json`, shown in Settings → Engines.
- **Hook:** called from `Tabbrowser.sys.mjs` right after `gZenSpaceRoutingManager.onBeforeAddTab` runs. Space routing runs first (it picks the space and container), then engine routing. Tests go next to `src/zen/tests/space_routing/`.
- **Navigating to a different site in an engine tab:** if the new site's rule says Gecko, show a one-time prompt: "Open in Gecko / Stay in Blink / Always stay". Never switch engines silently in the middle of a page.
- **Manual controls:** the tab context menu and URL bar get **Reopen in → Gecko / Blink / WebKit**.
- **Switching engines:**
  1. Read the current history list (URLs and titles) and the current URL.
  2. Optionally copy cookies (see above).
  3. Create the new browser, rebuild history as far as the engine allows (otherwise only the current URL), load it, and swap it into the same tab so its position, space, split group and pinned/essential state are kept.
  4. Page state (JS, form contents, scroll position) is lost. Say so in the UI.

---

## Smart routing (milestone M8)

> Later milestone. It needs working engine tabs (M4–M6) first. It extends `ZenEngineRouter`; it doesn't replace it.

`ZenEngineRouter` runs an ordered list of checks. Each one returns a decision (`gecko`, `blink`, `webkit`, or `no opinion`), a strength (`force`, `prefer` or `suggest`), and a short reason.

| Order | Check | Strength | Example reason |
|---|---|---|---|
| 1 | **User rules** (routing JSON) | force | "You chose Blink for qmk.fm" |
| 2 | **Privacy rules** | force Gecko (veto) | "Kept in Gecko: 14 trackers blocked" |
| 3 | **Feature requirements** | prefer / suggest | "Uses WebHID (Blink only)" |
| 4 | **Measured performance** | suggest only | "Loads ~40% faster in Blink (12 visits each)" |
| 5 | Default | n/a | Gecko |

- **Conflicts.** If a privacy veto (2) blocks a feature requirement (3), ask the user once, using Firefox's notification bar. Remember the answer as a user rule (1).
- **When decisions apply.** Checks that run before the page loads (rules, headers, curated lists) can pick the engine before anything loads, so nothing reloads. Checks that only fire after the page has loaded (tripwires, performance) only ever *suggest*, because switching means a reload (see Routing).
- **Explaining decisions.** The chosen engine and its reason show in the tab's engine-badge tooltip. Suggestions use `gBrowser.getNotificationBox(browser)` ("This site wants WebUSB. Reopen in Blink? / Always / Not now"). No new UI beyond that, in line with the lightweight-UI requirement.
- **Rule format.** Smart-routing outcomes are written to the same `zen-engine-routing.json` as user rules, with `"source": "user" | "suggested-accepted" | "privacy" | "feature" | "perf"`, so the user can see and delete them.

### Check 2: privacy rules

- **Blocklists via Dhyana's own blocker.** The built-in `adblock-rust` engine (see Content blocking) loads the same lists as uBlock Origin (EasyList, EasyPrivacy, uBlock filters). uBlock can't be queried by other code, so Dhyana keeps its own copy of the lists. Signals:
  - The site itself is listed, e.g. a domain-wide block rule or a malware/tracker list entry → force Gecko (or block, as uBlock would).
  - **Tracker count:** during Gecko visits, a parent-process observer (`http-on-modify-request`) checks each third-party request against the blocker and keeps a rolling count per site. Above the threshold (pref) → force Gecko.
- **Firefox tracking protection.** Gecko's URL classifier (`nsIURIClassifier`, used by Enhanced Tracking Protection) can be queried directly in the parent process, as a second signal.
- **User privacy rules** (`"type": "privacy"` entries in the routing JSON):
  - "Never open these domains in Blink"
  - "Always Gecko in these containers"
  - "Always Gecko above N trackers"
  - "Always Gecko for these categories": banking, health, government, as a curated domain list
- **Why Gecko is the default for privacy:** Gecko tabs keep uBlock Origin's full filtering (including cosmetic filters), containers, and Firefox's fingerprinting protections. Blink tabs only get the built-in blocker.

### Check 3: feature requirements

Strongest first:

1. **Response headers (before the page renders).** A parent-process observer reads `Permissions-Policy` / `Feature-Policy` for `usb`, `hid`, `serial`, `bluetooth`, `window-management`, etc. A Blink-only feature requested for the site itself (`self`) → **prefer** Blink, decided before the page renders.
2. **Curated list.** A small `zen-engine-sites.json`, shipped with Dhyana and updated through remote settings like Firefox's per-site webcompat fixes: `{ match, engine, reason }` for sites known to need Blink, or known to break in it.
3. **Access tripwires (Gecko tabs).** A `JSWindowActor` child installs accessors on `Navigator.prototype` (`usb`, `hid`, `serial`, `bluetooth`) and `window` (`showDirectoryPicker`, `showOpenFilePicker`), which record the access and return `undefined`, so pages see the same result as in plain Firefox. The first access sends one message to the parent → **suggest** Blink. One suggestion per site per session at most; never retried after "Not now".
4. **`<iframe allow="usb …">` / `allow="hid"`** found by the same actor → suggest.

Explicitly **not** used: text-matching "please use Chrome" banners (too unreliable), and user-agent sniffing.

### Check 4: measured performance

**Passive by default.** Background double loads aren't the default because they repeat requests, can trigger server-side effects, and compare logged-in pages against logged-out ones.

- **Collected per (site, engine) during normal use:**
  - Navigation Timing (TTFB, DOMContentLoaded, load)
  - LCP, CLS, INP
  - long-task total
  - main-thread CPU time
  - peak memory
  - dropped frames during scroll
- **How:** Gecko uses `PerformanceObserver` in a `JSWindowActor`; Blink and WebKit run the same small observer script through the engine's script-injection API. Same script everywhere, so the numbers are comparable.
- **Fair comparison:** stored alongside whether the built-in blocker was on. Only runs with the same blocker setting are compared, so Blink doesn't look slow just because uBlock isn't filtering it.
- **Storage:** `<profile>/zen-engine-perf.sqlite`, local only, never uploaded, cleared with site data, kept for a limited time (pref, default 90 days).
- **Decision:** suggest switching only when both engines have at least N visits (pref, default 5), the medians differ by more than X% (pref, default 25%) on the main score (LCP for content sites, INP for interactive apps), and a bootstrap confidence interval doesn't overlap zero. Never switches automatically.
- **Optional active benchmark.** "Benchmark this site" in the tab context menu:
  - Loads the current URL in the other engine in a hidden view, in a throwaway context with no cookies (GET requests only).
  - 3 cold + 3 warm loads each, and only when the machine is idle and on AC power.
  - Results go into the same database, flagged `"active": true`. Pages that need a login are skipped automatically: if the logged-out load is redirected to a sign-in page, the result is discarded.

### Tests

- Mochitests with the mock backend covering:
  - check order and veto handling
  - the conflict prompt
  - one suggestion at most per site
  - `Permissions-Policy` header detection (with a test server)
  - tripwire accessors return `undefined` and report access once
- Unit tests for the statistics (thresholds, confidence intervals, comparing only runs with the same blocker setting).

---

## Performance baseline

Dhyana must be at least as fast as the Zen release it's based on for everything that doesn't use an engine tab, and ideally a bit faster.

### Rule 1: no cost until used

- No CEF or WPE library is loaded, and no engine process started, until the first engine tab is opened. Check with `about:processes` and `/proc/<pid>/maps` on a fresh start.
- Engine modules (`ZenEngineRouter`, `ZenEngineManager`, the custom element) load lazily (`ChromeUtils.defineESModuleGetters`) and add nothing to Zen's startup scripts.
- The router hook in `Tabbrowser.sys.mjs` costs one fast check when there are no rules for the site: no file reads, and no async work on the tab-opening path. The rules file is read once in the background after startup.
- Smart-routing observers (headers, tripwires, perf observer) are off until engine tabs have been used at least once, and they only attach to sites that might match (pref gate).
- Shut down idle engines (`zen.engines.idle-shutdown-seconds`), returning memory to the baseline.

### Rule 2: measure against Zen, every change

The benchmarks run on terra's build host, using the same Firefox version, build options and machine for both sides.

| Metric | Tool | Budget vs. Zen with the same Firefox base |
|---|---|---|
| Cold and warm startup to first paint | `mach talos-test` `ts_paint`, `sessionrestore` | ≤ +1% |
| Tab open / switch / close | `tabpaint`, `tabswitch` | ≤ +1% |
| Page load (Gecko tabs) | `tp6`-style local page set via `mach raptor` (or browsertime) | ≤ +1% |
| Speedometer 3 / JetStream | `mach raptor` | ≤ −1% (no regression beyond noise) |
| Parent-process memory, 20 Gecko tabs, no engine tabs | `about:memory` dump script | ≤ +2 MB |
| Download size / disk | package size | Base package ≤ +5% (Blink engine is a separate download) |

- `dhyana-build bench <name>` (to add to terra's script) runs this set against an unmodified Zen tree with the same Firefox base, and prints the difference with confidence intervals. A change that breaks a budget needs an explicit reason in its commit.
- Engine tabs themselves are compared against the same engine's own browser (see [Testing](#testing)), not against Gecko.

### Rule 3: where "a bit faster" can come from

These are build and configuration options, kept as small appended `# dhyana` blocks in `configs/linux/mozconfig`, and each kept only if the benchmarks above show a win:

- CPU-specific build: `-march=x86-64-v3` (needs AVX2), as a separate optimized download next to the generic one.
- Check that Zen's PGO/LTO settings (`scripts/download_pgo_extended_corpus.py`) are fully used on Linux; profile with Dhyana's own startup and tab workflows added to the training run.
- Linker and allocator choices (mold for dev builds only; keep Firefox's own memory allocator, mozjemalloc).
- Lazy-loading or deferring any Zen startup work found in profiles (`--profile-startup` / Firefox Profiler). Those fixes are general enough to offer back to Zen upstream.

No feature work is allowed to trade baseline speed for engine-tab features.

---

## Integration with inherited features

| Feature | Module | Work needed |
|---|---|---|
| Vertical tabs, sidebar, favicons | `src/zen/tabs/` | Mostly works through the `MozBrowser` shim. Add a small engine badge on the tab (pref). |
| Spaces | `src/zen/spaces/`, `space-routing/` | Engine tabs belong to a space like any other tab. Each space's container decides the engine context. |
| Split view | `src/zen/split-view/ZenViewSplitter.mjs` | Must handle `<zen-engine-browser>` as a split panel. Resizing calls `setSize`. Drag-to-split works. |
| Glance | `src/zen/glance/ZenGlanceManager.mjs` | Glance opens a link from an engine tab in the **same engine** by default. The animation works because the frame is a WebRender image. |
| Essentials / pinned | `ZenPinnedTabManager.mjs` | Save `engine` with the pinned entry. |
| Session store | `src/zen/sessionstore/` + upstream sessionstore | Save `engine` and the history list. Restore lazily (an engine tab isn't created until it's selected). |
| Tab unloader | upstream `TabUnloader` patch | Discarding an engine tab closes its view and keeps the history list for restore. |
| Compact mode, little window | `compact-mode/`, `little-window/` | Should work with no changes; verify. |
| Boosts (per-site CSS) | `src/zen/boosts/` | Gecko-only in v1. Later: inject Boost CSS through CEF/WPE user stylesheets. |
| Mods (UI themes) | `src/zen/mods/` | Mods only style the Zen UI, so no changes. Mods can target `[engine]`. |
| Downloads | `src/zen/downloads/` | Engine downloads appear in Zen's download list via `onDownload`. |
| Find bar | upstream findbar patch | Route find to `view.find` when the selected browser is an engine tab. |
| Media controls | `src/zen/media/` | Basic: audio indicator and mute. Full media session controls (play/pause in the media bar) come later. |

---

## Browser-process services for Blink tabs

Blink and Chromium's `content/` layer implement the web APIs. The embedder provides everything that needs UI or OS access. All of it is drawn in Dhyana's own UI.

| Service | Engine hook | Dhyana implementation |
|---|---|---|
| **WebUSB / WebHID / Web Serial / Web Bluetooth device choosers** | CEF permission and chooser handlers (**check which ones CEF's off-screen mode exposes; patch CEF if needed**) | `ZenEngineChoosers.mjs`: a device-list panel anchored to the URL bar, using Zen's popup styling |
| Permissions (camera, microphone, notifications, location, clipboard, MIDI) | `CefPermissionHandler` / WPE `permission-request` | Reuse Firefox's permission prompt UI, saved in Dhyana's own permission store and keyed by engine + origin |
| File chooser, including File System Access directory picker | `CefDialogHandler` / WPE `run-file-chooser` | `nsIFilePicker`, which uses xdg-desktop-portal on Linux |
| JS alert / confirm / prompt / beforeunload | `CefJSDialogHandler` / WPE `script-dialog` | the built-in tab-modal prompts |
| Popups and `window.open` | `CefLifeSpanHandler::OnBeforePopup` / WPE `create` | New engine tab or popup window in the **same engine and context**, so `window.opener` works |
| Context menu | `CefContextMenuHandler` | Firefox's content-area context menu, filled from engine data |
| Downloads | `CefDownloadHandler` / WPE `download-started` | Dhyana's downloads panel |
| Fullscreen | display handler | Firefox's fullscreen path for the window |
| Notifications | permission + display | Firefox's alerts service (desktop notifications) |
| DevTools | CEF DevTools | Separate DevTools window; no remote debugging port in release builds |
| Printing | engine print API | Engine's own print-to-PDF first; system printing later |

### Linux device access

WebUSB, WebHID and Web Serial need the user to have device permissions. Settings → Engines → Devices should show a short explanation of the udev rules, the same as for Chrome. Flatpak builds need `--device=all`, or must document the limitation.

---

## Sign-in

Google (and some others) block sign-in from embedded browsers ("This browser or app may not be secure", OAuth `disallowed_useragent`). Detection is secret and changes, and Google's Device Bound Session Credentials make copied cookies less reliable over time. So sign-in is a **capability with a fallback**, not a guarantee.

### Tier 1: look like ordinary Chromium

- CEF built on the full Chrome layer, so its environment matches Chromium as closely as possible.
- User agent and client hints match the actual Chromium version exactly. No "CEF" or "Headless" tokens.
- Remote debugging off in release builds. No automation flags.

### Tier 2: hand sign-in off to Gecko (`ZenEngineAuthHandoff.sys.mjs`)

Triggered when an engine tab starts navigating to a known identity-provider sign-in URL (configurable list: `accounts.google.com/o/oauth2/*`, `login.microsoftonline.com/*/oauth2/*`, `appleid.apple.com/auth/*`, …), or when Tier 1 is detected to have failed (a known error page or `disallowed_useragent`).

1. Engine tab → `onAuthNavigation(req)`. The router cancels that navigation in the engine.
2. Open the same URL in a **Gecko** popup, using the same container as the engine tab's context.
3. Watch that popup's navigations. When it reaches a URL whose origin matches the original site (the OAuth `redirect_uri`), cancel it in Gecko.
4. Load that callback URL in the original **engine** tab. The site sets its own session cookie in the engine; identity-provider cookies stay in Gecko.

**Limits:**
- Popup flows that report back with `window.opener.postMessage`. Relaying the message across engines (Gecko popup → engine opener) is a stretch goal. Until then, these sites fall back to "open this site in Gecko".
- Google Identity Services One Tap and FedCM may behave differently in CEF. Test them.
- Signing into Google's own services (Gmail, Drive, Meet) *inside* Blink isn't supported. Route those sites to Gecko.

### Monitoring

A scheduled CI job runs a real sign-in against a test Google account in a Blink tab (Tier 1) and through the handoff (Tier 2), so we know when Google changes its detection before users do.

---

## Content blocking in engine tabs

Gecko extensions (uBlock Origin) don't run in engine tabs. v1 ships one built-in blocker:

- **`adblock-rust`** (used by Brave; licence MPL-2.0, same as Zen), vendored as a Rust crate. Gecko's build already compiles Rust.
- Filter lists: EasyList, EasyPrivacy, uBlock Origin filters. Updated through a remote-settings-style download.
- Hooks: CEF `CefResourceRequestHandler::OnBeforeResourceLoad` / WPE `decide-policy` and resource-load hooks. Cosmetic filtering is a stretch goal.
- Toggle per site from the URL bar's site panel.

---

## WebKit

- Built behind `--enable-zen-engine-webkit` and the pref `zen.engines.webkit.enabled` (off by default).
- Roles: (1) **first backend for the rendering and input prototype**, because WPE is built to be embedded and outputs dmabufs; (2) developer feature: "Open in WebKit (approximate Safari)".
- The UI must say it is *not* Safari: graphics, media, fonts and enabled features differ.
- If keeping WPE up to date (security fixes) becomes a burden, drop it before it falls behind.

---

## Security

### Update policy (Blink)

- Chromium publishes security fixes about weekly, some for flaws already being exploited.
- **Policy:** ship a CEF update within **7 days** of each Chrome stable security release (**48 hours** if the flaw is being exploited).
- **Stale-engine safeguard:** each build embeds the Chromium version it shipped with. Through remote settings, the browser learns the latest Chromium security release. If the build is behind by more than the grace period:
  1. Blink tabs are limited to sites the user has explicitly put in routing rules.
  2. After a second grace period, Blink tabs are disabled, with a banner telling the user to update.
- The same mechanism applies to WPE, with WebKitGTK/WPE security advisories as the source.

### Other rules

- Keep CEF's sandbox and site isolation on. Never use `--no-sandbox` in release builds.
- No remote debugging port in release builds (it's a security risk and a sign-in detection signal).
- Engine data folders live inside the Dhyana profile and inherit its permissions.
- Deny file:// in engine tabs by default, apart from what file pickers grant.
- Crash isolation: an engine renderer crash shows the usual "tab crashed" page for that tab. A crash of the whole CEF browser process closes every Blink tab but never takes down the Gecko parent process. Making that true is an explicit acceptance test for M3.

---

## Build and packaging

- **mozconfig options:** `--enable-zen-engine-blink`, `--enable-zen-engine-webkit` (in `configs/linux/mozconfig`; declared in `src/zen/moz.configure`).
- **CEF:** use the prebuilt **minimal binary distribution** from cef-builds.spotifycdn.com, pinned by version and SHA-256 in a new `engines.json` next to `surfer.json`. Download it in `npm run download`. Build CEF from source only if we need to patch it (likely for device choosers).
- **WPE:** link the system `libwpewebkit` and `libWPEPlatform` for development; bundle pinned versions for releases.
- **Size:** CEF adds roughly 200+ MB unpacked. Consider a separate download fetched on first use ("Blink engine component"), so the base download stays Zen-sized.
- **Flatpak:** CEF's sandbox inside Flatpak needs care (`zypak` is used by other Chromium Flatpaks). Device access needs `--device=all`.
- **Licences:** CEF and Chromium (BSD-style), WPE (LGPL, dynamically linked) and `adblock-rust` (MPL-2.0) are all compatible with MPL-2.0 distribution. Bundling them needs the licence files, which `surfer license-check` must allow for.
- **Rebase cost:** Firefox (every 4 weeks, already handled by `npm run sync`) plus CEF (every 4 weeks, plus security releases). A CEF version bump should be a one-line change in `engines.json` with CI checking it.

---

## Testing

### Automated

- **MockBackend** (always built): produces solid-colour frames, records input it receives, and lets tests trigger any delegate callback. Use it for all UI integration tests (`src/zen/engines/tests/`, run with `npm test`): routing, split view, glance, sessionstore round-trips, tab unloading, choosers, the auth-handoff state machine.
- **gtests** (`npm run test:gtest`): `ZenEngineSurface` buffer lifetime, coordinate and DPR conversion, key and IME mapping.
- **CEF/WPE smoke tests** in CI: start the real engine, load a local page, check the first frame arrives and a click is delivered.

### Acceptance list (Blink, manual + scripted where possible)

| Test | Exercises |
|---|---|
| VIA / Vial keyboard configurator | WebHID + device chooser |
| ESP Web Tools / ESPHome web installer | Web Serial |
| Android Flash Tool (flash.android.com) | WebUSB |
| Ledger or Trezor web app | WebUSB + popups |
| vscode.dev → Open Folder | File System Access |
| Google Meet with camera, mic and background blur | permissions, media, GPU |
| A third-party site with "Sign in with Google" and one with Microsoft | Tier 1, then Tier 2 sign-in |
| A WebGPU demo | GPU features |
| Typing Japanese / Chinese with fcitx5 or IBus | IME |
| Split view: Gecko tab + Blink tab, resize, swap | layout, sizing |
| Glance from a Blink tab | popups, animation |
| Restart with Blink tabs pinned in two spaces | sessionstore |
| Kill a Blink renderer process / the CEF browser process | crash isolation |

### Performance targets

- Input-to-frame latency in a Blink tab within **~1 frame** (16 ms at 60 Hz) of the same page in Chromium.
- No CPU pixel copies per frame once M2 lands (check with a profiler).
- Opening a Blink tab when Blink is already running: under 300 ms to first frame on a warm start.

---

## Milestones

| | Milestone | Done when |
|---|---|---|
| **M0** | Standalone spike | A small Linux test app outside Dhyana renders a WPE page (and a CEF page) off-screen, takes input, and gets dmabufs. Answers: can dmabufs be exported, and in what format/modifiers? |
| **M1** | WPE tab in Dhyana (copy path) | `<zen-engine-browser engine="webkit">` shows pages through shared memory; URL bar, title, back/forward, click and typing work. MockBackend + first mochitests. |
| **M2** | Zero-copy frames | dmabuf → WebRender external image, no CPU copy; DPR and fractional scaling correct; resize without flicker. |
| **M3** | CEF backend | Blink tabs at M1–M2 level; CEF message pump integrated; helper binary; crash isolation; `browsingContext` audit done. |
| **M4** | Feature integration | Routing, Reopen in…, split view, glance, spaces, essentials, sessionstore, tab unloader, downloads, find bar. |
| **M5** | Browser services | Device choosers (WebUSB/HID/Serial/Bluetooth), permissions, file pickers incl. File System Access, popups, JS dialogs, context menu, IME polish. Most of the acceptance list passes. |
| **M6** | Sign-in + blocking | Tier 1 checked; Tier 2 handoff; `adblock-rust`; optional cookie copy; sign-in monitoring job. |
| **M7** | Hardening and release | Update policy and stale-engine safeguard, separate engine download, Flatpak, settings UI, docs. All Performance baseline budgets met. |
| **M8** | Smart routing | Privacy veto, feature detection (headers, curated list, tripwires), passive perf comparison with suggestions, optional active benchmark; all within the lightweight-UI rule and the performance budgets. |

**Go/no-go checks, decided by M0 or M3, before investing further:**
1. Can CEF's off-screen mode expose the WebUSB/WebHID/Serial/Bluetooth choosers, with or without a small CEF patch?
2. Does Tier 1 Google sign-in work in an off-screen CEF tab? (If not, Tier 2 becomes required for M6.)
3. Can WebRender use an outside dmabuf from the parent process as an image without a patch to WebRender? If not, how big is the patch?

---

## Open questions / risks

| Risk | Impact | Mitigation |
|---|---|---|
| CEF off-screen mode lacks some device choosers | Blink tabs lose their main reason to exist | Check at M0. Patch CEF (build from source) if needed. |
| WebRender external-image API not usable for non-video sources | Delays M2 | Fall back to the copy path. Write the smallest possible `gfx/webrender_bindings` patch. |
| dmabuf format/modifier mismatch between engine and Gecko GPU drivers (NVIDIA especially) | Black frames or copies | Negotiate formats at start-up; fall back to the copy path per GPU. |
| `browsingContext == null` assumptions in tabbrowser and code inherited from Zen | Crashes and broken features | M3 audit; guards in our existing patches; MockBackend tests on every inherited feature. |
| Accessibility (screen readers can't see engine tab contents) | Unusable for screen-reader users in engine tabs | Out of scope for v1; a banner on engine tabs when an assistive technology is running; research bridging the engines' accessibility trees (AT-SPI on Linux). |
| Google changes embedded-browser detection | Sign-in breaks | Tier 2 handoff; monitoring job. |
| Memory: three network stacks / GPU processes | Higher RAM use | Lazy start, shut down idle engines, show engine memory in `about:processes`. |
| Two upstream rebase cycles | Maintenance load | Keep patches minimal; CEF bump = `engines.json`; CI builds against CEF beta early. |
| IME and keyboard edge cases (dead keys, compose, layouts) | Typing bugs | Dedicated test matrix (fcitx5, IBus, compose key). |
| Engine code slows down plain Gecko browsing | Dhyana slower than Zen | Performance baseline rules 1–2; `dhyana-build bench` on every branch. |
| Smart-routing suggestions feel naggy or wrong | Users turn it off | Suggestion-only after the page loads; at most one per site; strict confidence thresholds; every decision explained and removable. |
| Tracker counting / tripwires reveal browsing patterns | Privacy regression | Data only stored locally, only for sites the user visits, cleared with site data, never uploaded. |

---

## Prefs

| Pref | Default | Meaning |
|---|---|---|
| `zen.engines.blink.enabled` | `true` (if built) | Allow Blink tabs |
| `zen.engines.webkit.enabled` | `false` | Allow WebKit tabs (developer feature) |
| `zen.engines.show-tab-badge` | `true` | Engine badge on tabs |
| `zen.engines.idle-shutdown-seconds` | `300` | Shut down an engine this long after its last tab closes |
| `zen.engines.cookie-copy` | `"ask"` | `"ask" \| "always" \| "never"` when switching engines |
| `zen.engines.auth-handoff.enabled` | `true` | Tier 2 sign-in handoff |
| `zen.engines.blink.stale-grace-days` | `7` | Days behind the latest Chromium security release before restrictions start |
| `zen.engines.contentblocking.enabled` | `true` | Built-in blocker in engine tabs |
| `zen.engines.smart-routing.enabled` | `true` | Run checks 2–4 of smart routing |
| `zen.engines.smart-routing.privacy.tracker-threshold` | `10` | Blocked third-party requests per page above which a site stays in Gecko |
| `zen.engines.smart-routing.features.tripwires` | `true` | Watch for Blink-only API access in Gecko tabs |
| `zen.engines.smart-routing.perf.min-visits` | `5` | Visits per engine before comparing |
| `zen.engines.smart-routing.perf.min-difference` | `0.25` | Relative difference in medians needed to suggest a switch |
| `zen.engines.smart-routing.perf.retention-days` | `90` | How long performance samples are kept |
