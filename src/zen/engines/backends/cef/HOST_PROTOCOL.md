# dhanya-cef-host ↔ Gecko protocol (v1)

CEF can't run in the Gecko parent process: libcef's allocator shim clashes with
mozjemalloc (see `cef-build` notes). The spec also requires that a CEF
browser-process crash never takes down Gecko. So CEF's browser process runs in
its own executable, `dhanya-cef-host`, and Gecko talks to it over one socket.

This file is the contract between the two halves. Change it only by editing
this file in the same commit as both sides.

## Processes

- **Gecko parent** (`CefBackend` / `CefView` in libxul, `backends/cef/`) spawns
  the host lazily on the first Blink tab: `engines/blink/dhanya-cef-host`, with
  `--ipc-fd=<n>` (one end of a `socketpair(AF_UNIX, SOCK_SEQPACKET)`),
  `--root-cache=<profile>/engines/blink`, `--ozone=x11|headless`, and
  `--locale=<app locale>`.
- **dhanya-cef-host** owns `CefInitialize`, the `CefApp` and `CefClient`, every
  OSR browser, and CEF's own message loop (`CefRunMessageLoop`, or
  `multi_threaded_message_loop` if that works better). It reads the socket on its
  own thread and posts work to the CEF UI thread.
  - The host must not link libxul, mozglue or mozjemalloc. Check with `ldd`.
  - It uses glibc malloc. `dhanya-cef-helper` stays its `browser_subprocess_path`.
- Gecko never blocks on the host. Every request is fire-and-forget, or answered
  by a later message.

## Framing

- `SOCK_SEQPACKET`: one datagram is one message, up to 64 KiB.
- Each message is a fixed header followed by a body:
  ```c
  struct DhanyaMsgHeader { uint32_t type; uint32_t viewId; uint32_t bodyLen; uint32_t seq; };
  ```
  Then come `bodyLen` bytes, a little-endian packed struct per type.
- Strings are `uint32_t len` + UTF-8 bytes, with no NUL terminator.
- File descriptors ride along with `SCM_RIGHTS`, up to 4 per message.
- `viewId` 0 means the process itself, not a view.
- Define the structs once, in `backends/cef/host/DhanyaHostProtocol.h`, which both
  sides include. That file has plain C types and nothing from Mozilla or CEF.
  It is the authoritative layout of every body below; this file only names the
  fields. `host/DhanyaHostIpc.h` (header-only, no allocation) writes and reads
  messages and does `sendmsg`/`recvmsg` with fds, for both sides.
- Readers ignore trailing bytes they don't know, so a later version can append
  fields to a body.
- `DHANYA_HOST_PROTOCOL_VERSION = 1`. Features added since announce
  themselves with `HELLO_REPLY` capability bits instead (see Extending the
  protocol).

## Messages: Gecko → host

| type | body |
|---|---|
| `Hello` | protocol version, app version, Gecko pid, then (after the string) Gecko flags: `FRAME_FENCES`, `ALLOW_EME` |
| `CreateView` | viewId, contextId (`ctx-<n>`, or private), initial URL, cssW, cssH, dpr, `wantsShared` (dmabuf), background RGBA, frame rate |
| `CloseView` | viewId |
| `LoadURI` / `GoBack` / `GoForward` / `Stop` | url or none |
| `Reload` | bypassCache |
| `SetSize` | cssW, cssH, dpr |
| `SetActive` | bool (inactive maps to `WasHidden(true)`) |
| `SetFocus` | bool |
| `SetZoom` / `SetMuted` | double / bool |
| `Mouse` | type (down, up, move, leave), x, y, button, modifiers, clickCount |
| `Wheel` | x, y, dX, dY, deltaMode, modifiers |
| `Key` | type (down, up, press), key, code, keyCode, text, modifiers, repeat. A keydown with text also inserts it (the host sends Chromium RawKeyDown + Char), so no separate keypress is needed. |
| `ImeSetComposition` / `ImeCommit` / `ImeCancel` | text, cursor |
| `FrameAck` | ring index or shm generation, released by the compositor |
| `NewWindowReply` | requestId, allow, plus the new viewId to adopt (0 means open in the same tab). See New windows. |
| `ContextMenuCommand` | requestId, command (or cancel), string arg. See Context menus. |
| `ShowDevTools` | on the inspected view: devtoolsViewId, cssW, cssH, dpr, inspect point (or none), wantsShared, frame rate. See DevTools. |
| `CloseDevTools` | on the inspected view |
| `Shutdown` | — |

Coordinates and sizes are CSS pixels and modifiers use `nsIZenEngineView`'s
constants, exactly as the IDL has them.

## Messages: host → Gecko

| type | body |
|---|---|
| `HelloReply` | protocol version, CEF version, Chromium version, `sharedTextureSupported`, host pid, then (after the strings) `capabilities` (`DHANYA_CAP_*`) |
| `ViewCreated` | viewId |
| `ViewClosed` | viewId: the page closed itself (`window.close()`); Gecko closes the tab |
| `URLChanged` | url, isSameDocument |
| `TitleChanged` | title |
| `FaviconChanged` | list of urls |
| `LoadingState` | loading, canGoBack, canGoForward |
| `LoadProgress` | double |
| `LoadError` | code, url, text |
| `History` | index, entries `{url, title}` (sent after each commit and title change). If the list doesn't fit a message, a window around the current entry (`firstIndex`, `totalCount`). |
| `Cursor` | CSS cursor name |
| `Status` | text |
| `Audio` | playing |
| `NewWindowRequest` | requestId, url, disposition, user gesture |
| `RendererGone` | status (killed, crashed or OOM). Gecko shows the tab-crashed page. |
| `FrameShmSetup` / `FrameShm` | see Frames |
| `FrameDmabufSetup` / `FrameDmabuf` | see Frames |
| `PopupShow` / `PopupRect` / `PopupHide` | popup layer rect (CSS px) |
| `ImeRange` | composition caret rect, for the IME candidate window |
| `ContextMenu` | requestId, x, y, type/media/edit flags, link/src/page/frame URLs, title text, selection, spelling. See Context menus. |
| `ContextMenuClosed` | requestId: the host dropped an unanswered menu; Gecko hides it |

Every delegate callback in `nsIZenEngineViewDelegate` maps 1:1 onto one of
these messages. `onFirstPaint` fires on the first frame message for a view.

## Frames

There are two layers per view: `main` (layer 0) and `popup` (layer 1), the
`PET_POPUP` select dropdowns.

**CPU path (M1; always available and the fallback):**

1. **Setup.** For each view and layer the host creates a
   `memfd_create("dhanya-frame")` sized to `stride * h * 2` (double-buffered).
   It sends that fd once in `FrameShmSetup{layer, generation, w, h, stride, format=BGRA8, halfSize}`.
   The memfd is sealed against shrinking, so Gecko can map it read-only safely.
   On a resize, it creates a new memfd and bumps `generation`.
2. **Painting.** In `OnPaint`, the host copies the dirty rects into the free half,
   then sends `FrameShm{layer, generation, half, dirtyRects[]}` with no fd.
   The half always holds a complete frame; the dirty rects (device px, at most
   64, else their bounds) are what changed since the last frame Gecko got.
3. **Ack.** Gecko uploads the frame and replies `FrameAck{layer, generation, half}`.
4. **Backpressure.** The host never writes a half that hasn't been acked. If both
   halves are busy, it keeps the newest frame in a private buffer and the
   damage unioned, and sends that frame when an ack frees a half.

**dmabuf path (M2; only when `sharedTextureSupported` and `wantsShared`):**

1. **Setup.** For each view and layer the host allocates a ring of 6 GBM/dmabuf
   buffers with the same format and size as CEF's frames. It sends their fds once,
   in `FrameDmabuf{layer, generation, w, h, fourcc, modifier, planes[{stride,offset}], ring=6}`. (6: WebRender keeps a replaced frame ~3 frames for the GPU.)
2. **Painting.** In `OnAcceleratedPaint`, the host copies CEF's texture into a
   free ring slot with a GPU blit before returning. CEF's buffer is only valid
   during the callback. It then sends `FrameDmabuf{layer, generation, slot, dirty}`.
   The slots' fds come in one `FrameDmabufSetup` per slot (a slot can have up
   to 4 planes, so all 3 don't always fit one message).
   **Fences.** If Gecko's `Hello` set `FRAME_FENCES`, the host doesn't wait for
   the blit (no `glFinish`). It creates an `EGL_ANDROID_native_fence_sync`
   fence after the blit and sends its sync_file fd with `FrameDmabuf`. Gecko
   passes the fence on to whatever reads the slot, either the compositor's GL
   or the native layer commit, and never blocks on it itself. With no fence
   (an older Gecko, or EGL without the extension), the host does `glFinish`
   first, as before.
3. **Ack and backpressure.** `FrameAck{slot}` and backpressure work the same as
   on the CPU path, except that with no free slot the frame is dropped and the
   host asks CEF to repaint once a slot is acked.
4. **Gecko side.** Each slot is imported once as a `DMABufSurface`. It is shown
   as a WebRender external image through a `<video>` element's ImageContainer,
   the way decoded video is shown. With WebRender's native compositor (a
   Wayland subsurface per compositor surface), the page gets a layer of its own,
   which the system compositor can composite or scan out directly. A slot is
   acked once its cross-process ref count shows nothing uses it.

## New windows

`OnBeforePopup` must answer synchronously, but Gecko answers asynchronously, and
the spec wants `window.opener` to keep working. So the host lets CEF create the
new window (windowless, hidden, same request context) and sends
`NewWindowRequest`. Then, on `NewWindowReply`:

- deny: the host closes the new window.
- allow with `newViewId`: Gecko has made a tab. The host binds the new window
  to that viewId and sends `ViewCreated(newViewId)`. It inherits the opener's
  size and frame path until Gecko sends `SetSize`.
- allow with 0: the host closes the new window and loads the URL in the
  opener's view.

## Context menus

The host builds no native menu. On a context menu, it sends `ContextMenu`
with what was clicked and keeps CEF's menu callback until Gecko answers. Gecko
draws its own menu and answers `ContextMenuCommand` exactly once per
requestId, with the chosen command or `cancel`.

- **Commands the host runs:** back, forward, reload, stop; undo, redo, cut,
  copy, paste, paste-as-plain-text, delete, select-all (in the frame the menu
  was opened in); replace-misspelling (arg: the word) and add-to-dictionary.
- **view-source:** the host sends `NewWindowRequest` for
  `view-source:<frame or page url>` with disposition `new-foreground-tab`. On
  allow it opens a fresh browser, as for a ctrl-click. (CEF's own
  `ViewSource()` writes a temp file and opens a text editor, so it isn't used.)
- **inspect:** does nothing on the host. Gecko answers `cancel` and sends
  `ShowDevTools` with the menu's point instead (see DevTools).
- **Gecko-side, answered with `cancel`:** open link in a new tab or window,
  copy link, save link, copy and save image, and anything else that needs only
  the URLs. CEF 158 has no clipboard or copy-image API, so the host cannot do
  copy-link or copy-image. Gecko copies the link URL itself, and copies the
  image from `srcUrl`.
- **linkText isn't available.** CEF doesn't expose the link's text, only an
  image's `title`/`alt` (`titleText`, usually empty). The `frame` type bit
  means frameUrl is set; it is set in the main frame too.
- **Cut strings:** strings are cut to the `DHANYA_CM_MAX_*` sizes, for
  example a long selection or a `data:` image URL. The `truncated` bits say
  which ones were cut.
- **When the host drops a menu:** a pending menu is cancelled if the view
  starts a cross-document navigation, is hidden (`SetActive(false)`), closes,
  loses its renderer, or gets a newer menu. The host then sends
  `ContextMenuClosed`. `SetFocus(false)` does not cancel, because Gecko's
  popup takes focus.
- **Stale and unknown commands:** a command for an unknown or closed
  requestId is ignored. An unknown command id cancels the menu.

## DevTools

Chrome DevTools for a view is one more windowless view. Gecko picks its id,
as for `CreateView`, and asks with `ShowDevTools` on the inspected view.
Ids: Gecko → host 64 `ShowDevTools`, 65 `CloseDevTools`; no host → Gecko
messages. The host advertises it with `DHANYA_CAP_DEVTOOLS` (bit 4) in
`HelloReply`, and Gecko sends neither message without it. The bit needs a
CEF built with the off-screen DevTools patch (`CEF_HAS_OSR_DEVTOOLS`): stock
CEF ignores windowless info for DevTools and opens a window. A host without
it answers any `ShowDevTools` with `ViewClosed(devtoolsViewId)`.
- **Opening.** The host calls `CefBrowserHost::ShowDevTools` with windowless
  `CefWindowInfo` and a client that is an ordinary host view for that id. It
  answers `ViewCreated(devtoolsViewId)`. From then on, frames, input, IME,
  cursor, title, popups and its own context menu all use the per-view
  messages under that id.
- **Already open.** A second `ShowDevTools` focuses the open DevTools and
  inspects the new point, if there is one; its id and size are ignored.
- **Closing.** It closes on `CloseDevTools`, on `CloseView(devtoolsViewId)`,
  when the inspected view closes or loses its renderer, or when the frontend
  closes itself. In every case except `CloseView`, the host sends
  `ViewClosed(devtoolsViewId)`.
- **Context.** DevTools uses the inspected view's request context. For a
  private view that is the in-memory context, so DevTools settings and state
  never reach disk.
- **Remote debugging stays off.** The host still strips
  `--remote-debugging-port`; DevTools runs over CEF's in-process frontend
  channel only.
- **No separate DevTools messages.** `DEVTOOLS_OPENED` and `DEVTOOLS_CLOSED`
  aren't needed: `ViewCreated` and `ViewClosed` on the DevTools view say the
  same, and Gecko-chosen ids can't collide with Gecko's own. The range keeps
  0x140–0x14F for later.

## Media: protected content

Ids: host → Gecko 0x1A0 `EmeBlocked`. No capability bit: an older host just
never sends it.

- **DRM is off unless Gecko allows it.** `Hello`'s Gecko flags carry
  `DHANYA_GECKO_ALLOW_EME` (bit 1), from the pref
  `zen.engines.blink.widevine.enabled` (default false: using Widevine in
  Blink needs a licence agreement with Google). Without the flag the host
  sets Chromium's `webkit.webprefs.encrypted_media_enabled` to false on every
  request context, before its first page loads. Pages then get
  `NotSupportedError` for every key system except ClearKey, even if
  Chromium's component updater has put a Widevine CDM in the profile.
- **`EmeBlocked`** (viewId; `isMainFrame`, then key system and frame URL):
  a page asked for `com.widevine.alpha` or `com.microsoft.playready` through
  `navigator.requestMediaKeySystemAccess` and got `NotSupportedError`. Sent
  once per document and system. `dhanya-cef-helper` wraps that function in
  each renderer script context (`helper/HelperMedia.cpp`) and tells the host
  with a CEF process message. The host accepts only those two system names,
  and Gecko decides by the tab's own URL, so a compromised renderer can at
  most make its own tab reopen in Gecko.
- **What Gecko does** (`ZenEngineDrm.sys.mjs`): sites in
  `zen.engines.drm.gecko-sites` never load in Blink; on `EmeBlocked` it
  reopens the tab in Gecko with a notice, or only offers to.

## Media: controls and media keys

Ids: Gecko → host 160 `MediaAction`; host → Gecko 0x1A1 `MediaSession`, and
0x10B `Audio`. Capability `DHANYA_CAP_MEDIA_SESSION` (bit 11). It needs our
`cef-media-session.diff` (`CEF_HAS_MEDIA_SESSION`): stock CEF tells its client
nothing about media, and its `CefAudioHandler` takes the sound away from the
speakers. A host without it sends neither message, and its tabs have no sound
icon and no media controls.

- **`Audio`**: the page makes sound. Drives the tab's sound icon. Muting
  (`SetMuted`) doesn't change it.
- **`MediaSession`**: the state of Chromium's media session, which covers both
  `navigator.mediaSession` and plain media elements longer than 5 s. Sent whole
  after each change, metadata included.
- **Artwork**: the host lets the page's renderer download and decode the
  largest image (at most 512 px) and sends the pixels as the one frame of
  `DHANYA_LAYER_ARTWORK`. Gecko never fetches a URL or decodes an image that a
  Blink page names.
- **`MediaAction`**: a button or media key, for the page's media session.
- **What Gecko does** (`CefMedia.cpp`): each view with media gets a Gecko
  `MediaController` with an id of its own. `MediaControlService` handles it
  like a Gecko tab's, so MPRIS, media keys and Zen's media cards follow. The
  marked `SetExternalActionHandler` in `MediaController.h` returns its
  actions. In private windows the metadata stays out, as for Gecko tabs
  (`media.privatebrowsing.metadata.enabled`).
- The host turns off Chromium's own media key handling and MPRIS player
  (`HardwareMediaKeyHandling`), or the desktop would list two players.
- Not covered: MPRIS `xesam:url` (Gecko reads it from a BrowsingContext),
  volume (Chromium's media session has none), and Gecko's optional pausing of
  other tabs (`media.audioFocus.management`, off by default).

## Media: picture-in-picture

Ids: Gecko → host 161 `PipEnter`, 162 `PipSize`, 163 `PipCommand`; host →
Gecko 0x1A2 `PipState`. Capability `DHANYA_CAP_PIP` (bit 12), from our
`cef-osr-picture-in-picture.diff` (`CEF_HAS_OSR_PICTURE_IN_PICTURE`). Gecko
says it can show the window with `DHANYA_GECKO_PIP` in `Hello`; otherwise
`document.pictureInPictureEnabled` stays false.

- A video enters by the page's or Chromium's own button, by Gecko's context
  menu (`PipEnter`: the video at that point) or from Zen's media card
  (`MediaAction` 9). `PipState` then opens Gecko's window
  (`ZenEnginePip.sys.mjs`).
- Its frames are `FrameShm` messages of `DHANYA_LAYER_PIP`, also while the page
  itself uses dmabufs, and also while the tab is hidden. They fit into the
  last `PipSize`.
- Trade-offs: frames are copied through the CPU, so a large window costs more
  than Firefox's. There is no document picture-in-picture, and no seek bar,
  subtitles or fullscreen in the window. Firefox's hover toggle on videos isn't
  there; the context menu item is.

## Other host policy

- `file://` navigations are refused (spec, Security).

## Extending the protocol (several sessions at once)

Several features are being added in parallel. To keep merges trivial, each one
takes message ids only from its own range and doesn't bump
`DHANYA_HOST_PROTOCOL_VERSION`. Instead, it advertises support with one bit in
`HELLO_REPLY` (add a `uint32_t capabilities` field there if it doesn't exist
yet; the first session to need it adds it as `DHANYA_CAP_*`). Each feature gets
the capability bit listed in the table. Gecko checks the bit before it sends
anything in that range.

| feature (owner) | Gecko → host ids | host → Gecko ids | capability bit |
|---|---|---|---|
| core: frames, input, vsync, gestures (`cef-gecko`) | 1–63 | 0x100–0x13F | 0–3 |
| DevTools (`cef-host`) | 64–79 | 0x140–0x14F | 4 |
| device pickers (`cef-devices`) | 80–95 | 0x150–0x15F | 5 |
| browser UI: dialogs, files, downloads, permissions, fullscreen, find, print, zoom, tooltips (`cef-browser-ui`) | 96–143 | 0x160–0x18F | 6–9 |
| passwords and autofill (`cef-autofill`) | 144–159 | 0x190–0x19F | 10 |
| media: DRM, media session, PiP (`cef-media`) | 160–191 | 0x1A0–0x1BF | 11–12 |
| accessibility (`cef-a11y`) | 192–207 | 0x1C0–0x1CF | 13 |
| extensions (`cef-extensions`) | 208–239 | 0x1D0–0x1EF | 14 |
| session restore and unloading (`engine-tabs`) | 240–255 | 0x1F0–0x1FF | 15 |
| privacy and security (`cef-privacy`) | 0x200–0x20F | 0x210–0x21F | 16 |

The rules:
- Fields may only be appended to existing structs. The header already says
  readers ignore extra bytes.
- When two features need the same new field, the one that merges first adds it,
  and the other adapts on merge.
- Document each new message under its own `##` section in this file.

## Lifetime and failure

- If the host exits or the socket hits EOF, Gecko marks every Blink view dead and
  shows the tab-crashed page on each Blink tab. Gecko itself keeps running. The
  next Blink tab respawns the host.
- The host exits on EOF from Gecko, so it never outlives Dhanya.
- `Shutdown` → the host closes its browsers, calls `CefShutdown`, then `_exit(0)`.
  Gecko waits 2 s, then `SIGKILL`s it.
- When the last Blink view closes, Gecko sends `Shutdown` after the
  `zen.engines.idle-shutdown-seconds` grace period (ZenEngineManager's idle
  timer calls `nsIZenEngineBackend.shutdown()`; default 300 s, -1 = never).

## Ownership

- **Host session:** `backends/cef/host/` (the executable,
  `DhanyaHostProtocol.h`), its moz.build and staging into `dist/bin/engines/blink/`,
  plus the `package-manifest.in` lines.
- **Gecko session:** `backends/cef/` C++ in libxul: `CefBackend`, `CefView` as a
  proxy implementing `nsIZenEngineView`, spawn and death handling, frame receipt
  and display in `<zen-engine-browser>`, and the `"blink"` backend registration.
- `ZenCefRuntime` / `libdhanyacef.so` in-process loading becomes unused. The
  Gecko session removes it, or keeps only `IsAvailable()`, `GetVersion()` and
  `GetEngineDir()`.
