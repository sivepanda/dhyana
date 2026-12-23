# Dhanya's CEF patches

Applied to the CEF repository (not to Chromium) by
`npm run engines:build-patched`. Each file applies to a clean checkout of the
commit in `engines.json` on its own, in any order. Generated wrappers (`libcef_dll/`, `include/capi/`) are not
in them: `tools/translator.sh` makes those.

They end in `.diff`, not `.patch`: `npm run import` applies every
`src/**/*.patch` to Firefox.

| Patch | Header define | Adds |
|---|---|---|
| `cef-device-chooser.diff` | `CEF_HAS_DEVICE_CHOOSER` | `CefPermissionHandler::OnShowDeviceChooser` |
| `cef-osr-devtools.diff` | `CEF_HAS_OSR_DEVTOOLS` | windowless `CefBrowserHost::ShowDevTools` |

The host checks the defines, so it also builds against stock CEF, without
these features.

One trap when editing the headers: the translator skips a method, without any
message, if its `/*--cef(...)--*/` attributes contain a character it doesn't expect,
such as the `-` in `default_retval=-1`. The build then fails late with
"abstract class" errors in `libcef_dll/`.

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
