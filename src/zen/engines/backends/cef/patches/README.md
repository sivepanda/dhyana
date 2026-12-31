# Dhyana's CEF patches

Applied to the CEF repository (not to Chromium) by
`npm run engines:build-patched`. Each file applies to a clean checkout of the
commit in `engines.json` on its own, in any order, except that
`cef-notifications.diff` needs `cef-extensions.diff` before it. Generated
wrappers (`libcef_dll/`, `include/capi/`) are not in them:
`tools/translator.sh` makes those.

They end in `.diff`, not `.patch`: `npm run import` applies every
`src/**/*.patch` to Firefox.

| Patch | Header define | Adds |
|---|---|---|
| `cef-accessibility.diff` | none (no API change) | selection end, scroll offsets and caret browsing for windowless accessibility |
| `cef-btm-exceptions.diff` | `CEF_HAS_BTM_EXCEPTIONS` | the `cef.btm_exceptions` preference: sites that bounce tracking protection leaves alone |
| `cef-clear-site-data.diff` | none (the host tries the call) | `Storage.clearDataForOrigin` takes `*` and `*.example.com`, with a start time, and can leave out the data of extensions (clearing data) |
| `cef-device-chooser.diff` | `CEF_HAS_DEVICE_CHOOSER` | `CefPermissionHandler::OnShowDeviceChooser` |
| `cef-osr-devtools.diff` | `CEF_HAS_OSR_DEVTOOLS` | windowless `CefBrowserHost::ShowDevTools` |
| `cef-extensions.diff` | `CEF_HAS_EXTENSION_HANDLER` | `CefExtensionHandler` and `CefExtensionManager`: tabs, buttons and permissions of Chrome extensions |
| `cef-find-scroll.diff` | none | find scrolls to the match |
| `cef-frame-isolated-world.diff` | `CEF_HAS_FRAME_ISOLATED_WORLD` | `CefFrame::GetIsolatedV8Context`, `GetSecurityOrigin`, `ConvertRectToRootView` (autofill) |
| `cef-media-session.diff` | `CEF_HAS_MEDIA_SESSION` | audible state, media session state and media key actions |
| `cef-media-session-muted.diff` | none | a muted tab keeps its media session, as in Firefox |
| `cef-osr-picture-in-picture.diff` | `CEF_HAS_OSR_PICTURE_IN_PICTURE` | video picture-in-picture for windowless browsers |
| `cef-osr-worker-canvas.diff` | none | with external begin frames, a worker's canvas that stops drawing no longer stops the frames of its page (Google Maps) |
| `cef-notifications.diff` | `CEF_HAS_NOTIFICATION_HANDLER` | `CefNotificationHandler`, from `CefBrowserProcessHandler::GetNotificationHandler`: the client shows web notifications |
| `cef-optional-widevine.diff` | none | lets `enable_widevine=false` build; CEF insists on true |
| `cef-partitioned-cookies.diff` | `CEF_HAS_PARTITIONED_THIRD_PARTY_COOKIES` | the `PartitionBlockedThirdPartyCookies` feature: third-party cookies that would be blocked are kept apart for each top-level site, as in Firefox |
| `cef-private-fingerprinting.diff` | `CEF_HAS_PRIVATE_FINGERPRINTING`, `CEF_HAS_NORMAL_WINDOW_FINGERPRINTING`, `CEF_HAS_WINDOW_NOISE_EXCEPTIONS` | in private windows, and in normal ones with strict protection, a rounded `navigator.hardwareConcurrency` as in Firefox, and canvas noise (Firefox's stricter mode; its default only marks exported PNGs); `CefSetWindowNoiseExceptions` for sites that go without |
| `cef-referrer-policy.diff` | none | pages can't loosen the referrer policy for other origins (`unsafe-url` and the like), as Firefox does for other sites |
| `cef-request-checks.diff` | `CEF_HAS_REQUEST_CHECKS` | `CefRequest::GetTopFrameOrigin` and `CefRequestContextHandler::OnBeforeConnection` for WebSocket and WebTransport (tracker blocking) |
| `cef-windowless-dialogs.diff` | `CEF_HAS_WINDOWLESS_DIALOGS` | windowless browsers ask the client instead of crashing on Chromium's dialogs |

The host checks the defines, so it also builds against stock CEF, without
these features.

One trap when editing the headers: the translator skips a method, without any
message, if its `/*--cef(...)--*/` attributes contain a character it doesn't expect,
such as the `-` in `default_retval=-1`. The build then fails late with
"abstract class" errors in `libcef_dll/`.

Another: everything added to the public headers, types too, goes inside
`#if CEF_API_ADDED(CEF_EXPERIMENTAL)`. Otherwise the patch step stops with
"Hashes for version ... do not match".

## cef-partitioned-cookies.diff

With third-party cookies blocked, Chromium already allows cookies that a site
marks as `Partitioned`, and reads them back only under the same top-level site.
The patch marks the others too when they are set, in the two places where that
happens: `URLRequestHttpJob` (`Set-Cookie`) and `RestrictedCookieManager`
(`document.cookie`, `cookieStore`). Clearing and limits are Chromium's own.

- Only cookies with `Secure`, which `Partitioned` needs. In a third-party frame
  Chromium ignores the others anyway, because of `SameSite`.
- Where full access is allowed, by the Storage Access API or a setting, new
  cookies aren't partitioned. An older partitioned one with the same name, domain
  and path is left out then, or a server could see the anonymous session first.
- A feature, so it can't change while Chromium runs.

## cef-device-chooser.diff, for upstream

**Problem.** WebUSB, WebHID, Web Serial and Web Bluetooth choosers all go
through `chrome::ShowDeviceChooserDialog`, which needs a `Browser` window. For
Alloy style browsers it does nothing, so every `requestDevice()` is cancelled
right away and the client never hears about it.

**Change.**
- `patch/patches/chrome_browser_device_chooser.patch` adds an optional
  callback in front of the dialog, in the style of
  `SetCreatePermissionPromptFunction`. The call sites also pass which API is
  asking.
- `CefPermissionHandler::OnShowDeviceChooser` gives the client the requesting
  frame, origin, type and a `CefDeviceChooser` (options, `Select`, `Cancel`,
  `Refresh`). A `CefDeviceChooserObserver` reports changes.
- Enumeration, filters, blocklists and stored grants stay in Chromium's own
  `ChooserController` classes.
- Returning false keeps today's behaviour in both styles. The API is marked
  `added=experimental`.

## cef-osr-devtools.diff, for upstream

**Problem.** `ShowDevTools` with `windowless_rendering_enabled` logs "Windowless
rendering is not supported for this DevTools window" and opens a native window.
`DevToolsWindow` creates the frontend's WebContents without an off-screen
view, and needs a `Browser`.

**Change.** CEF only, no Chromium patch. When the window info is windowless and
the client has a `CefRenderHandler`, CEF creates an ordinary windowless Alloy
browser for the frontend and connects it with `DevToolsUIBindings`, Chrome's
own class for that. Windowed DevTools is unchanged.

**Not available there:** the eye dropper, the certificate viewer, "Search" on a
selection and opening a second DevTools window for a worker, because
Chromium's versions need a `Browser` window. `OnBeforeDevToolsPopup` isn't
called.

## cef-extensions.diff, for upstream

**Problem.** Chrome extensions run in Alloy style browsers, but find no tabs:
`tabs.query` is empty, the tab events never fire and `tabs.create` fails, because
Chromium looks for `Browser` windows. The client can't see an extension's button
or approve its permissions.

**Change.**
- `CefExtensionHandler` (from `CefBrowserProcessHandler::GetExtensionHandler`):
  the client says which browsers are tabs, opens, selects and closes them for
  extensions, and hears about changed extensions and buttons.
- `CefExtensionManager`: the installed extensions of a request context, their
  permissions and buttons, enabling, and the click on a button.
- `patch/patches/chrome_browser_extensions_windowless.patch` calls these from
  `tabs_api.cc` and `extension_tab_util.cc`. It applies after CEF's own
  `chrome_browser_extensions`, which changes the same files.
- In the same patch, `chrome_extension_registrar_delegate.cc`: the client grants
  the permissions of external extensions. Chromium grants them all when it
  loads such an extension at start-up, also those that an update added.
- And `extension_registrar.cc`, a Chromium bug: when `runtime.reload()` installed
  an update that needs approval, the registry kept the old version until restart.

Without a handler nothing else changes.

## cef-media-session.diff, for upstream

**Problem.** A CEF client can't tell whether a browser makes sound, can't see
`navigator.mediaSession`, and can't send it media keys. Chromium's own Linux
MPRIS and media key support works only for the process as a whole.

**Change.** CEF only, no Chromium patch. `CefMediaSessionObserver` observes the
WebContents and its `content::MediaSession`:
- `CefDisplayHandler::OnAudibleStateChange` and `OnMediaSessionChange` (a
  dictionary with metadata, artwork, position and supported actions);
- `CefBrowserHost::SendMediaSessionAction`.

## cef-osr-picture-in-picture.diff, for upstream

**Problem.** `requestPictureInPicture()` fails for windowless browsers, because
Chromium shows the video in a native window.

**Change.** CEF only, no Chromium patch. For windowless browsers CEF supplies its
own `content::VideoOverlayWindow`. It draws the video surface with a small
compositor and passes the frames to `CefRenderHandler::OnPictureInPicturePaint`.
The client shows them in its own window. Off unless the client returns true
from `IsPictureInPictureSupported`.

**Limits.** Frames are CPU bitmaps (BGRA), at the size of the client's window.
Document picture-in-picture is not covered.

## cef-request-checks.diff, for upstream

**Problem.** A client that filters requests by top-level site can't see that
site: `GetFirstPartyForCookies()` is empty inside cross-site frames, and service
workers have no frame to ask. WebSocket and WebTransport connections never reach
the client at all.

**Change.**
- `CefRequest::GetTopFrameOrigin` returns the top-level origin from Chromium's
  `net::IsolationInfo`, for frames, workers and navigations.
- `CefRequestContextHandler::OnBeforeConnection` can allow, block or delay a
  WebSocket or WebTransport connection. It is called on the IO thread. Dropping
  the callback blocks, unlike in `OnBeforeResourceLoad`.
- `patch/patches/content_worker_websocket.patch` adds an optional function for
  WebSockets from shared and service workers, in the style of
  `SetCreatePermissionPromptFunction`. Chromium's own hooks get only a frame,
  which these don't have.

**Limits.** The top-level origin is empty for WebTransport from shared and
service workers, and wherever Chromium gives none, such as some downloads. For
workers of a cross-site frame it may be the top-level site, not the full origin.

## cef-optional-widevine.diff

Not a proposal for upstream. With `enable_widevine=true`, Chromium's component
updater downloads Google's CDM into every profile by itself, and its licence
needs an agreement Dhyana doesn't have. DRM sites open in Gecko instead. To
turn Widevine back on, set `enable_widevine=true` in both `gn-env*.sh`; the
patch can stay.
