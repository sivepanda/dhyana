# dhyana-cef-host ↔ Gecko protocol (v1)

CEF can't run in the Gecko parent process: libcef's allocator shim clashes with
mozjemalloc (see `cef-build` notes). The spec also requires that a CEF
browser-process crash never takes down Gecko. So CEF's browser process runs in
its own executable, `dhyana-cef-host`, and Gecko talks to it over one socket.

This file is the contract between the two halves. Change it only by editing
this file in the same commit as both sides.

## Processes

- **Gecko parent** (`CefBackend` / `CefView` in libxul, `backends/cef/`) spawns
  the host lazily on the first Blink tab: `engines/blink/dhyana-cef-host`, with
  `--ipc-fd=<n>` (one end of a `socketpair(AF_UNIX, SOCK_SEQPACKET)`),
  `--root-cache=<profile>/engines/blink`, `--ozone=x11|headless`,
  `--locale=<app locale>`, `--render-node=</dev/dri/renderD…>` (the card Gecko
  draws with) and `--hardware-video=1` (decode video on it).
  - The host and Chromium must never look for another card: on a laptop with two,
    one may be broken with its driver blocked. Without a node there are no GPU
    frames and no hardware decoding. NVIDIA cards get no hardware decoding
    either, which costs more CPU than it saves. Unless the node is NVIDIA's,
    `GpuGuard.h` keeps NVIDIA's EGL, Vulkan and VA-API libraries out of all
    processes.
- **dhyana-cef-host** owns `CefInitialize`, the `CefApp` and `CefClient`, every
  OSR browser, and CEF's own message loop (`CefRunMessageLoop`, or
  `multi_threaded_message_loop` if that works better). It reads the socket on its
  own thread and posts work to the CEF UI thread.
  - The host must not link libxul, mozglue or mozjemalloc. Check with `ldd`.
  - It uses glibc malloc. `dhyana-cef-helper` stays its `browser_subprocess_path`.
- Gecko never blocks on the host. Every request is fire-and-forget, or answered
  by a later message.

## Framing

- `SOCK_SEQPACKET`: one datagram is one message, up to 64 KiB.
- Each message is a fixed header followed by a body:
  ```c
  struct DhyanaMsgHeader { uint32_t type; uint32_t viewId; uint32_t bodyLen; uint32_t seq; };
  ```
  Then come `bodyLen` bytes, a little-endian packed struct per type.
- Strings are `uint32_t len` + UTF-8 bytes, with no NUL terminator.
- File descriptors ride along with `SCM_RIGHTS`, up to 4 per message.
- `viewId` 0 means the process itself, not a view.
- Define the structs once, in `backends/cef/host/DhyanaHostProtocol.h`, which both
  sides include. That file has plain C types and nothing from Mozilla or CEF.
  It is the authoritative layout of every body below; this file only names the
  fields. `host/DhyanaHostIpc.h` (header-only, no allocation) writes and reads
  messages and does `sendmsg`/`recvmsg` with fds, for both sides.
- Readers ignore trailing bytes they don't know, so a later version can append
  fields to a body.
- `DHYANA_HOST_PROTOCOL_VERSION = 1`. Features added since announce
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
| `AutofillCommand` | frameId, documentId, origin, json. See Passwords and autofill. |
| `ShowDevTools` | on the inspected view: devtoolsViewId, cssW, cssH, dpr, inspect point (or none), wantsShared, frame rate. See DevTools. |
| `CloseDevTools` | on the inspected view |
| `Shutdown` | — |

Coordinates and sizes are CSS pixels and modifiers use `nsIZenEngineView`'s
constants, exactly as the IDL has them.

## Messages: host → Gecko

| type | body |
|---|---|
| `HelloReply` | protocol version, CEF version, Chromium version, `sharedTextureSupported`, host pid, then (after the strings) `capabilities` (`DHYANA_CAP_*`) |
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
| `AutofillEvent` | x, y, width, height, kind, then frameId, documentId, origin, ancestorOrigins, json. See Passwords and autofill. |

Every delegate callback in `nsIZenEngineViewDelegate` maps 1:1 onto one of
these messages. `onFirstPaint` fires on the first frame message for a view.

## Frames

There are two layers per view: `main` (layer 0) and `popup` (layer 1), the
`PET_POPUP` select dropdowns.

**CPU path (M1; always available and the fallback):**

1. **Setup.** For each view and layer the host creates a
   `memfd_create("dhyana-frame")` sized to `stride * h * 2` (double-buffered).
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
- **Cut strings:** strings are cut to the `DHYANA_CM_MAX_*` sizes, for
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
messages. The host advertises it with `DHYANA_CAP_DEVTOOLS` (bit 4) in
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

## Device choosers

WebUSB, WebHID, Web Serial and Web Bluetooth pickers. Chromium enumerates and
filters the devices and stores the grants; Gecko only draws the list and
answers. Ids: Gecko → host 80 `DeviceChooserReply`; host → Gecko 0x150
`DeviceChooserShow`, 0x151 `DeviceChooserUpdate`, 0x152 `DeviceChooserClose`.

It needs a CEF built with `patches/cef-device-chooser.diff`. The host then
sets `DHYANA_CAP_DEVICE_CHOOSER` (bit 5) in `HelloReply`. With a stock CEF
the bit is off, none of these messages are sent, and `requestDevice()` rejects
as if the user had cancelled.

| type | body |
|---|---|
| `DeviceChooserShow` | requestId, kind (`DHYANA_DC_KIND_*`), state bits, optionCount, the requesting frame's origin, then per option: id, signal (0–4, -1 none), flags (paired, connected), name |
| `DeviceChooserUpdate` | requestId, op (add, remove, change, state), state bits, option; the name follows for add and change |
| `DeviceChooserClose` | requestId: Chromium dropped the chooser (navigation, frame gone, view closed, or a newer chooser) |
| `DeviceChooserReply` | requestId, action (select, cancel, rescan), optionId |

- **One per view.** A newer chooser replaces the open one, which gets
  `DeviceChooserClose` first.
- **Option ids are stable** for the chooser's life, unlike Chromium's list
  indices. Selecting a device that has just gone cancels; it can't pick
  its neighbour.
- **Exactly one answer.** Select or cancel ends the chooser; later replies are
  ignored. Rescan keeps it open.
- **State bits:** the Bluetooth adapter is off, scanning, and initialized (the
  first enumeration finished; an empty list before that means "looking").
- **`BLUETOOTH_SCAN`** (`requestLEScan()`) is an allow/block prompt. Its options
  only inform; select allows and cancel blocks.
- **Limits:** at most `DHYANA_DC_MAX_INITIAL` options in Show, the rest follow
  as add updates. Names are cut to `DHYANA_DC_MAX_NAME` bytes.
- **Untrusted text.** Device names come from the devices: show them as plain
  text only.

## Privacy

Blink tabs may not be less private than Zen's own. Gecko decides
(`ZenEnginePrivacy.sys.mjs`, `ZenEngineData.sys.mjs`); the host applies it
(`HostPolicy.cpp`, `HostPrivacy.cpp`). Every body here is
`DhyanaPrivacy { uint32 requestId; uint32 value; }` and one string.

| id | message | direction | value | string |
|---|---|---|---|---|
| 0x200 | `PRIVACY_POLICY` | → host | – | settings, one `key=value` per line |
| 0x201 | `CLEAR_DATA` | → host | – | what to clear, one `key=value` per line |
| 0x202 | `NAVIGATION_VERDICT` | → host | 1 allow, 0 refuse | URL to load instead, or empty |
| 0x203 | `TRACKER_VERDICT` | → host | 1 allow, 0 block, 2 answer with the text | – or MIME type (`;base64`), newline, length, newline, body, script |
| 0x210 | `CHECK_NAVIGATION` | → Gecko | 1 main frame, 2 private, 4 may be stripped (bits); container id in bits 8–31 | where it comes from, newline, URL |
| 0x211 | `CLEAR_DATA_DONE` | → Gecko | 0 failed, 1 done, 2 partly | – |
| 0x212 | `SECURITY_STATE` | → Gecko | 1 https, 2 certificate error, 4 mixed content (bits) | – |
| 0x213 | `CHECK_TRACKER` | → Gecko | 1 image or media, 2 private, 4 URL was cut (bits); container id in bits 8–31 | top-level origin, newline, URL |

- **Policy.** With `DHYANA_GECKO_SENDS_POLICY` in `HELLO`, the host waits for
  the first `PRIVACY_POLICY` before `CefInitialize`, so Chromium never runs with
  its own defaults. It exits (code 5) if the policy doesn't come or Chromium
  refuses a required setting. A later policy applies to all contexts at once.
  Keys: `proxy.mode`, `.server`, `.bypass`, `.pac` (as in Chromium's `proxy` pref);
  `doh.mode` (`off`, `automatic`, `secure`), `doh.templates`; `cookies` (1 blocks
  third-party ones), `https-only`, `gpc`, `webrtc` (Chromium's IP handling
  policy), each also with `.private` for private views; `dnt`;
  `check-navigations`; `check-trackers` and `strip-queries`, also with
  `.private`; `fingerprinting` (1: canvas noise and a rounded processor count in
  normal windows; private ones always have them); `partition-cookies` (1: sites
  get third-party cookies, but other ones under each top-level site, where
  `cookies` would block them; needs `patches/cef-partitioned-cookies.diff` and
  the preference `zen.engines.blink.partition-cookies`).
- **Sites with less protection** (`ZenEngineExceptions`), as comma-separated
  lists in the policy:
  - `unprotected`, `unprotected.private`: hosts where the user turned the shield
    off. Third-party cookies are allowed there, as a content setting of
    Chromium's for pages of that host.
  - `bounce-exceptions`: sites that may pass the user on without losing what they
    stored: Mozilla's list, `unprotected`, and those with a cookie exception.
    Needs `patches/cef-btm-exceptions.diff`.
  - `noise-exceptions`, `noise-exceptions.private`: `canvas@site` and
    `processors@site`, from Mozilla's overrides, the user's own and
    `unprotected`. New renderers get them as a switch, new browsers in their
    extra info, others as a message, so a reload is enough. Chromium starts a
    renderer in advance: if an open tab goes to another site in one that is older
    than the last change, scripts that run at once can still see the old list.
    Older versions of `patches/cef-private-fingerprinting.diff` ignore them.
- **A new proxy needs a new host.** The proxy is passed to Chromium as switches.
  As a preference it reaches the network process late, and pages opened in that
  gap connect directly. If a later policy has other `proxy.*` lines, the host
  exits at once. Gecko stops it first anyway, then loads the tabs again.
  `fingerprinting` and `partition-cookies` work the same way: they are switches.
- **One host at a time.** A new host waits (up to 5 s) for `host.lock` in the
  root cache until the previous process is gone.
- **Navigations.** With `check-navigations=1` the host holds each page and frame
  load, redirects included, until Gecko has asked Safe Browsing.
- **Link tracking parameters.** With `strip-queries=1` the host also asks about
  each page (not frames) whose URL has a query. Gecko may answer with another
  URL, which CEF loads as a redirect, before anything is sent. It decides with its
  own list and exceptions (`nsIURLQueryStringStripper`), and only for pages that
  come from another site. "Where it comes from" is the redirecting URL, the
  referrer, or the page that navigates; empty for Gecko's own loads.
- **Bounce tracking.** Chromium's own protection (`DIPS`) is always on, with
  Firefox's times: an hour after a site only passed the user on, what it stored
  is deleted, unless the user used the site in the last 45 days. It needs
  third-party cookies to be blocked. Gecko isn't involved.
- **Trackers.** With `check-trackers=1` the host holds each third-party request
  (frames, redirects, workers, WebSocket and WebTransport too) until Gecko has
  looked it up in Zen's tracker lists. Not asked: main frames, and URLs with the
  top-level page's host. Gecko knows which other hosts are the same site.
  - View 0 is a worker. An empty origin means the page isn't known, so everything
    is third party. `ws:` and `wss:` are sent as `http:` and `https:`.
  - No answer in 10 s blocks the request. So does everything else that goes
    wrong, on both sides. CEF continues a request whose callback is dropped, so
    the host only holds them in a `HeldRequest`, which cancels.
  - Verdicts are kept for each URL, not host: Zen's exceptions are URL patterns.
    Every `PRIVACY_POLICY` empties them, even one with the same text.
  - It needs `patches/cef-request-checks.diff` (`CEF_HAS_REQUEST_CHECKS`). Without
    it the host can't apply the setting and exits with code 5; Gecko asks
    `nsIZenCefPrivacy.canCheckRequests` first.
- **Stand-ins.** For a blocked request Gecko can send a file instead (value 2 of
  `TRACKER_VERDICT`). They are the ones of Firefox's webcompat extension
  (SmartBlock), with its own list, read when needed (`ZenEngineStandIns`). The
  host lets the request go on, but only to a `CefResourceHandler`, so nothing is
  sent. Any page may read the answer, as in Firefox. `integrity` still fails.
  - An embed (a post, comments, a video) also has a script: the extension's own
    ones, wrapped as `send => command`. It runs once in the isolated world of the
    frame that has the embed (`helper/StandInRenderer.cpp`), and puts a
    placeholder there. `standIn` UI messages carry its questions to Gecko and
    back. The page can't call `send`, but its process could, so Gecko checks
    what is asked, and asks the user itself.
- **Cookies of held requests.** CEF adds all cookies to a request that has a
  handler, blocked third-party ones too. `DropCefCookies` takes them off;
  Chromium then adds the allowed ones.
- **Clearing.** Keys: `context` (container id), `kinds` (comma-separated
  `cookies`, `storage`, `cache`, `auth`, `certs`), `site` (a host and its
  subdomains; empty for all), `from` (ms since the epoch, 0 for all). "Partly"
  means that Gecko must also delete files when the host stops: stock CEF only
  clears storage of origins it can name. `patches/cef-clear-site-data.diff`
  lifts that.

## Browser UI

Dialogs, file pickers, downloads, permissions, fullscreen, find, print, zoom,
tooltips and drag. One message each way: `UiCommand` (Gecko → host, 96) and
`UiEvent` (host → Gecko, 0x160). The body is `{flags}` and one string, a piece
of a UTF-8 JSON object with a `"type"`. Flag `MORE` (1) says that the text
goes on in the next message of the same type and view. The whole object is at
most 16 MiB. viewId 0 is the process itself (downloads outlive their view).

- **Capabilities.** The host sets `DHYANA_CAP_UI` (bit 6) in `HelloReply`.
  Gecko sets `DHYANA_GECKO_UI` in `Hello`'s flags; without it the host sends
  no events and refuses the page's requests itself.
- **Requests.** An event with an `id` is a request, and the page waits for it.
  Gecko answers once with `reply {id, ok, …}`; later answers are ignored.
  Anything that goes wrong in Gecko answers `ok: false`.
- **Dropped requests.** When the page navigates, crashes or closes, the host
  refuses what is unanswered and sends `requestClosed {id}`, so Gecko hides
  its UI.
- **No UI.** Gecko answers a view that has nobody to show UI (DevTools) with
  `refuseAll`.
- **In Gecko.** C++ passes the JSON on unread (`nsIZenEngineUIChannel`).
  `ZenEngineUI.sys.mjs` sends each type to its feature module.

| event (host → Gecko) | body |
|---|---|
| `requestClosed` | id |
| `jsDialog` (request) | kind (`alert`, `confirm`, `prompt`), url (the frame's), text, value. Reply: value (`prompt`) |
| `beforeUnload` (request) | isReload, closing (during a `closeCheck`). Reply `ok`: leave |
| `closeChecked` | checkId, permit |
| `fileDialog` (request) | mode (`open`, `openMultiple`, `openFolder`, `save`), title, name, accept [{type, extensions (`.a;.b`), description}]. Reply: paths |
| `mediaAccess` (request) | url, camera, microphone, screen, screenAudio. `ok` grants all of them |
| `permission` (request) | url, types (`cef_permission_request_types_t` bits) |
| `fullscreen` | on: an element went fullscreen, or stopped. Gecko refuses with `exitFullscreen` |
| `tooltip` | text; empty: hide it |
| `findResult` | findId, total, current (1-based, 0: none yet), final |
| `selection` | text, at most 1000 characters. Answers `getSelection` |
| `wheelZoom` | in. The page let Ctrl+wheel through; the host undid Chromium's own zoom |
| `printRequest` | the page called `window.print()`. Gecko asks for a PDF and prints that |
| `pageSaved` | saveId, ok |
| `keyUnhandled` | key, code, text?. A Ctrl, Alt, Meta or function key, or Escape, that the page didn't use: Gecko runs its shortcut. With `text` (true): `/` or `?` outside of a text field, which open quick find, or a character typed after them before Gecko took the focus |
| `textInput` | on. A text field got or lost the focus; Gecko turns its IME on or off |
| `standIn` | frame, json: a placeholder's script has a question (Privacy, Stand-ins) |
| `keyUsed` | key, code. The page used a shortcut that `keyUnhandled` would have returned. Known from the keyup, which the page answers later |
| `navigateAnswer` | kind, data, frame, x, y. For link hints, what `ZenVimNavigationPage.js` says in a frame (`hints`, `hintsGone`, `address` of a link, `click` with a point of the view in DIP), or `frames`: the list a `navigate` with `tell` went to, sent before their answers |
| `navigateField` | during vim navigation a `<select>` got the focus, which uses letters itself |
| `imeRange` | x, y, width, height (CSS px in the view) of the text being composed |
| `dragStart` | dragId, ops, text?, html?, url?, title?, fileName? (an image, see `dragFile`), image? (PNG, base64), imageX, imageY. Gecko runs the drag and ends it with `dragEnd` |
| `dragCursor` | op: what dropping here would do (0 none, 1 copy, 2 link, 16 move) |
| `mediaState` | video, audio: what the page is capturing |
| `downloadStart` | downloadId, url, name, mimeType, total, pageUrl, userContextId, isPrivate, blank (the view was only opened for it), token (from `downloadUrl`). On the view, or on view 0 when it is gone |
| `downloadState` (view 0) | downloadId, state (`active`, `paused`, `interrupted`, `complete`, `canceled`, `gone`), received, total, reason (`cef_download_interrupt_reason_t`) |
| `notificationShow` (view 0) | key, name (the same name replaces), userContextId, isPrivate, origin, pageUrl, title, text, icon (`data:`), actions [title], silent, requireInteraction. Only with our CEF patch |
| `notificationHide` (view 0) | key. The page closed it |
| `features` (view 0) | notifications, windowlessDialogs (folder uploads, permission to write files, prompts without a display): what this host's CEF can do. Answers the command of that name |

| command (Gecko → host) | body |
|---|---|
| `reply` | id, ok, and what the request's row says |
| `refuseAll` | |
| `closeCheck` | checkId, prompt. May the tab close? Runs the page's `beforeunload`; without `prompt` a page that would ask counts as "no". Answered by `closeChecked`; the view stays open |
| `siteSettings` (view 0) | settings [{url, setting (`cef_content_setting_types_t`), value (`cef_content_setting_values_t`), isPrivate}]. Chromium's copy of Gecko's permissions |
| `exitFullscreen` | |
| `find` | findId, text, forward, matchCase, again. Always marks all matches |
| `stopFind` | keepSelection: the active match becomes the selection |
| `getSelection` | |
| `navigate` | command, everywhere, frame, tell. Vim navigation: JSON for `src/zen/find/ZenVimNavigationPage.js`, which `dhyana-cef-helper` runs in an isolated world. For the focused frame, then the ones around it until one does it; with `everywhere` for all of them, with `frame` (an id from `navigateAnswer`) for that one |
| `dragEnter` | x, y, ops, shift, ctrl, alt, and dragId (a drag that a Blink page started) or text?, html?, url?, title?, files? (paths) |
| `dragOver`, `drop` | x, y, ops, shift, ctrl, alt |
| `dragLeave` | |
| `dragFile` | dragId, path: write the dragged image there |
| `dragEnd` | dragId, x, y, op |
| `devToolsPanel` | panel: shows this panel of the open DevTools (`elements`, `console`, `network`, Chromium's names) |
| `standIn` | frame, json: an answer, or that the user allowed the embed |
| `savePage` | saveId, path, format (`pdf`, `html`, `png`: a picture of the whole page), background, paperWidth, paperHeight (inches). Answered by `pageSaved` |
| `setGeolocation` | latitude, longitude, accuracy; none of them: no position; clear: no override |
| `downloadAccept` (view 0) | downloadId, path. The transfer waits for this |
| `downloadPause`, `downloadResume`, `downloadCancel` (view 0) | downloadId |
| `notificationClick` (view 0) | key, action (index; none: the notification itself) |
| `notificationClosed` (view 0) | key, byUser |
| `features` (view 0) | |
| `downloadUrl` | url, token. Downloads it with the view's cookies |

Gecko's permission store decides. Chromium remembers its own answers too, so
Gecko sends `siteSettings` when the host starts and whenever a permission
changes; the host applies them to each context, also ones created later.

Closing a view doesn't stop its downloads: the host keeps the browser, hidden
and on `about:blank`, until they finish.

## Media: protected content

Ids: host → Gecko 0x1A0 `EmeBlocked`. No capability bit: an older host just
never sends it.

- **DRM is off unless Gecko allows it.** `Hello`'s Gecko flags carry
  `DHYANA_GECKO_ALLOW_EME` (bit 11), from the pref
  `zen.engines.blink.widevine.enabled` (default false: using Widevine in
  Blink needs a licence agreement with Google). Without the flag the host
  sets Chromium's `webkit.webprefs.encrypted_media_enabled` to false on every
  request context, before its first page loads. Pages then get
  `NotSupportedError` for every key system except ClearKey, even if
  Chromium's component updater has put a Widevine CDM in the profile.
- **`EmeBlocked`** (viewId; `isMainFrame`, then key system and frame URL):
  a page asked for `com.widevine.alpha` or `com.microsoft.playready` through
  `navigator.requestMediaKeySystemAccess` and got `NotSupportedError`. Sent
  once per document and system. `dhyana-cef-helper` wraps that function in
  each renderer script context (`helper/HelperMedia.cpp`) and tells the host
  with a CEF process message. The host accepts only those two system names,
  and Gecko decides by the tab's own URL, so a compromised renderer can at
  most make its own tab reopen in Gecko.
- **What Gecko does** (`ZenEngineDrm.sys.mjs`): sites in
  `zen.engines.drm.gecko-sites` never load in Blink; on `EmeBlocked` it
  reopens the tab in Gecko with a notice, or only offers to.

## Media: controls and media keys

Ids: Gecko → host 160 `MediaAction`; host → Gecko 0x1A1 `MediaSession`, and
0x10B `Audio`. Capability `DHYANA_CAP_MEDIA_SESSION` (bit 11). It needs our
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
  `DHYANA_LAYER_ARTWORK`. Gecko never fetches a URL or decodes an image that a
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
Gecko 0x1A2 `PipState`. Capability `DHYANA_CAP_PIP` (bit 12), from our
`cef-osr-picture-in-picture.diff` (`CEF_HAS_OSR_PICTURE_IN_PICTURE`). Gecko
says it can show the window with `DHYANA_GECKO_PIP` in `Hello`; otherwise
`document.pictureInPictureEnabled` stays false.

- A video enters by the page's or Chromium's own button, by Gecko's context
  menu (`PipEnter`: the video at that point) or from Zen's media card
  (`MediaAction` 9). `PipState` then opens Gecko's window
  (`ZenEnginePip.sys.mjs`).
- Its frames are `FrameShm` messages of `DHYANA_LAYER_PIP`, also while the page
  itself uses dmabufs, and also while the tab is hidden. They fit into the
  last `PipSize`.
- Trade-offs: frames are copied through the CPU, so a large window costs more
  than Firefox's. There is no document picture-in-picture, and no seek bar,
  subtitles or fullscreen in the window. Firefox's hover toggle on videos isn't
  there; the context menu item is.

## Extensions

Chrome extensions (Manifest V3, from the Chrome Web Store) in Blink tabs. Needs
`patches/cef-extensions.diff`; the `features` event then says `extensions: true`.
No message ids of its own: the settings travel in `PRIVACY_POLICY`, because
Chromium needs them before it starts, and the rest as browser UI commands and
events (JSON, above).

**Settings.** One line, `extensions=<JSON object>`, by extension id:
`{enabled, private, approved: [permission, …]}`. Without the line the feature is
off for the whole life of the host process: CEF gets no extension handler, and
extensions from an earlier run aren't loaded (`--disable-extensions`). Turning it
on or off needs a new host. A later policy with another object applies at once.

**Installing.** The host writes `<root cache>/extension-policy/managed/` and names
it to Chromium as its policy folder. Each id is `normal_installed` from the store;
Chromium downloads it, checks Google's signature, updates it, and removes it when
its entry goes. `extensions.install.denylist = ["*"]` stays, so the store's own
button does nothing. Every container installs its own copy.

**Approval.** An extension never runs before the user has agreed to what it asks
for, and stops when an update asks for more:

1. It is installed disabled. The `extension` event has `needsApproval`,
   `permissions` and `warnings` (the same as sentences).
2. Gecko asks the user, and puts exactly those `permissions` in `approved`. An
   empty list is a yes too; without `approved` nobody has been asked.
3. The host grants them if every one that the *installed* version asks for is in
   `approved`. The same check covers updates, restarts and other containers.

As in Chrome, an update waits while the extension is in use. It is applied at a
reload, a later update check or the next start.

`force_installed` would skip this: Chromium grants such extensions everything,
updates included. Unpatched, it does the same for `normal_installed` ones at the
next start (`chrome_browser_extensions_windowless.patch`).

Never allowed: `contentSettings`, `nativeMessaging`, `privacy` and `proxy`. They
could undo Zen's settings or reach programs outside the browser. An extension that
requires one isn't installed (`extensionFailed`, reason 18, which has no other
cause here); optional ones are refused.

**Tabs.** An engine view is a tab for extensions once Gecko has sent
`extensionTab`. Popups and other extension pages are normal views without it.

| command (Gecko → host) | view | body |
|---|---|---|
| `extensionTab` | tab | windowId, index, active, pinned. Also before the browser exists |
| `extensionWindow` | 0 | windowId of the focused window; "current window" for extensions |
| `extensionClick` | tab | id. The button was clicked: gives `activeTab` access |
| `extensionCreateTabReply` | new tab, or 0 | request. Sent through the new view, after `CREATE_VIEW`; view 0 refuses |
| `extensionList` | 0 | send every `extension` event again. Also makes the default container, so that extensions are installed without a tab |
| `extensionPopup` | any | maxWidth, maxHeight. The view takes the size of its page, 25x25 to 800x600; `extensionPopupSize` says it |

| event (host → Gecko) | view | body |
|---|---|---|
| `extension` | 0 | userContextId, id, name, version, description, optionsUrl, icon (data URL), enabled, needsApproval, blockedByPolicy, privateAllowed, permissions, warnings |
| `extensionRemoved` | 0 | userContextId, id |
| `extensionFailed` | 0 | userContextId, id, reason (Chromium's `InstallStageTracker::FailureReason`) |
| `extensionAction` | tab | id, title, badge, badgeColor (ARGB), popup, enabled, icon (data URL, if the extension set one). Only when it changed |
| `extensionClicked` | tab | id, popup: the URL to open in a new view, or empty; private: whether that view is a private one (only for `"incognito": "split"`) |
| `extensionPopupSize` | popup | width, height, CSS px |
| `extensionCreateTab` | 0 | request, userContextId, isPrivate, id, url, active, windowId (-1: focused). Refused after 30 s |
| `extensionActivateTab`, `extensionCloseTab` | tab | – |

**Not there.** `chrome.windows`, `tabs.move`, `highlight`, `duplicate` and groups
(there is no Chromium window), `action.openPopup`, side panels, keyboard shortcuts,
and `permissions.request` (it would need Chromium's own dialog). Extensions don't
see Gecko tabs.

**Data.** Removing an extension deletes what it stored. Clearing every site's data
leaves it alone (`cef-clear-site-data.diff`), and so does clearing on exit, except
for its `localStorage` and `CacheStorage`: those files are shared with the sites.

**Test store.** Not in release builds (`MOZILLA_OFFICIAL`). With
`DHYANA_CEF_HOST_TEST_EXTENSIONS` in its environment the host also takes
`testUpdateUrl` in an entry, for `http://127.0.0.1:` only. The host test and
`browser_blink_extensions.js` use it.

## Passwords and autofill

Capability bit 10, `DHYANA_CAP_AUTOFILL`. The host sets it only when built
against a CEF with `patches/cef-frame-isolated-world.diff`; without it there is
no autofill in Blink tabs, and nothing else changes.

A script (`helper/AutofillContent.js`) runs in an isolated world of every
http(s) frame. It shares the page's DOM but none of its JavaScript objects. It
talks to the host through CEF process messages, and the host to Gecko.

`AutofillEvent` kinds, with their JSON:

| kind | json |
|---|---|
| `Forms` | the document's forms and fields, pruned, with labels. No typed values, and only whether a password field is filled. |
| `Focus` | `{field, empty, text, click}`; the rect is the field's, in view CSS px |
| `Blur` | `{field, reason}`: focus left, or the page scrolled |
| `Input` | `{field, empty, text}`; `text` is always empty for password fields |
| `Submit` | `{form, reason, values: {field: {v, m}}}`: only after `capture` |
| `Edited` | a generated password was edited; as `Submit`, only after `capture` |

`AutofillCommand` JSON: `{op: "capture", on}` lets a document report submitted
values. `{op: "fill", fields: [{i, v, p, e}], auto, isGenerated}` fills fields
(`p`: only if it is, or has been, a password field, as Firefox; `e`: only if empty; `auto`: no click was
involved, so only empty, untouched, masked fields).

- **Origins:** `origin` and `ancestorOrigins` (parent first, top last) come
  from the host's browser process. The renderer sends its own origin too, only
  as a check: if it differs, the message belongs to a document that is being
  replaced, and is dropped. Frames with an opaque origin send nothing.
- **Commands are bound** to frameId, documentId and origin. The host compares
  the origin with the frame's current one, and the script compares the document
  id, so a fill can't land in the next page.
- **Private views:** the host drops `Submit` and `Edited`.
- **JSON is the page's word.** A compromised renderer can write anything
  there. Gecko never takes an origin from it.
- **Never log** the JSON, on either side.

## Accessibility

The page's accessibility tree goes to Gecko, which shows it to screen readers
under the tab's `<zen-engine-browser>`. Ids: Gecko → host 192 `A11yEnable`,
193 `A11yAction`, 194 `CaretBrowsing`; host → Gecko 0x1C0 `A11yUpdate`.
Capability: `DHYANA_CAP_ACCESSIBILITY` (bit 13).
- **Off by default.** A view collects and sends nothing until `A11yEnable(1)`,
  which Gecko sends only while its own accessibility service runs, and again
  for every new view and restarted host. `A11yEnable(0)` turns Chromium's
  accessibility off in the renderer and drops all state; a later
  `A11yEnable(1)` starts over with the whole tree.
- **Updates.** `A11yUpdate` carries a piece of a byte stream: `FIRST` starts a
  stream, `LAST` ends it, and Gecko applies it whole or not at all.
  `DhyanaHostAccessibility.h` defines the records and the limits. A stream
  above the limit is dropped by the host; a malformed one makes Gecko turn
  accessibility off for the view.
- **Units.** Bounds and scroll offsets are device pixels, relative to their
  container node.
- **Actions.** `A11yAction` names a node by the stream's tree number and DOM
  node id. Actions run in order; one whose node is gone is skipped. There is no
  reply: what it changed comes as an ordinary update. The host carries them out
  over CEF's in-process DevTools channel, attached with the first action.
- **Caret browsing** follows Gecko's `accessibility.browsewithcaret`.
- **CEF patch.** `patches/cef-accessibility.diff` changes no API. On a CEF
  without it, caret browsing has no effect, a selection outside text fields
  arrives without its end, and positions inside a scrolled container are only
  right after the container's next update.

## Other host policy

- `file://` navigations are refused (spec, Security).

## Vsync-driven frames (core, `cef-gecko`)

By default CEF paints windowless views on its own timer, which drifts against
the display: a frame can land just after a vsync and wait almost a whole
frame. With `DHYANA_CAP_EXTERNAL_BEGIN_FRAME` in `HelloReply`, Gecko creates
views with `DHYANA_VIEW_EXTERNAL_BEGIN_FRAME` (a `uint32_t viewFlags` after
`CreateView`'s url string) and sends `BeginFrame` to each shown view on every
vsync of Gecko's display. The host then calls `SendExternalBeginFrame()`.
Gecko sends them from its vsync thread, coalesced per view, so a busy Gecko
main thread doesn't delay them and they can't pile up. Hidden views get none.

With `DHYANA_CAP_SET_FRAME_RATE`, Gecko sends `SetFrameRate{Hz}` when a view's
window moves to a display with another refresh rate (`SetWindowlessFrameRate`).

## Extending the protocol (several sessions at once)

Several features are being added in parallel. To keep merges trivial, each one
takes message ids only from its own range and doesn't bump
`DHYANA_HOST_PROTOCOL_VERSION`. Instead, it advertises support with one bit in
`HELLO_REPLY` (add a `uint32_t capabilities` field there if it doesn't exist
yet; the first session to need it adds it as `DHYANA_CAP_*`). Each feature gets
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
- The host exits on EOF from Gecko, so it never outlives Dhyana.
- `Shutdown` → the host closes its browsers, calls `CefShutdown`, then `_exit(0)`.
  Gecko waits 2 s, then `SIGKILL`s it.
- When the last Blink view closes, Gecko sends `Shutdown` after the
  `zen.engines.idle-shutdown-seconds` grace period (ZenEngineManager's idle
  timer calls `nsIZenEngineBackend.shutdown()`; default 300 s, -1 = never).

## Ownership

- **Host session:** `backends/cef/host/` (the executable,
  `DhyanaHostProtocol.h`), its moz.build and staging into `dist/bin/engines/blink/`,
  plus the `package-manifest.in` lines.
- **Gecko session:** `backends/cef/` C++ in libxul: `CefBackend`, `CefView` as a
  proxy implementing `nsIZenEngineView`, spawn and death handling, frame receipt
  and display in `<zen-engine-browser>`, and the `"blink"` backend registration.
- `ZenCefRuntime` / `libdhyanacef.so` in-process loading becomes unused. The
  Gecko session removes it, or keeps only `IsAvailable()`, `GetVersion()` and
  `GetEngineDir()`.
