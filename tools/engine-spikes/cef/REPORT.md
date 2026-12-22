# CEF off-screen spike: M0 report

**CEF tested:** `158.0.7+g8900448+chromium-158.0.8127.108`, linux64 minimal
distribution (SHA-1 `8254a68ce46a6eff19c76ad964dcab5f5d50b02d`). This is the
highest-versioned build on the `stable` channel in the cef-builds index on
2026-12-16. The index also lists 156.0.35 with a *newer* upload date: that is a
backport to the old 156 branch, not the current stable.

**Machine:** Intel Iris Xe (ADL GT2, i915, `/dev/dri/renderD128`), Mesa 26.2.6,
plus an inactive NVIDIA dGPU (Optimus). Hyprland, `XDG_SESSION_TYPE=wayland`,
XWayland on `:0`. GTK 3.24.52, Linux 7.3.4.

There is no real X11 session on this machine. Everything labelled "X11" below
means the X11 protocol **through XWayland**.

Evidence:

- A committed copy of the logs and key PNGs from the runs quoted here is in
  [`evidence/`](evidence/). Paths written as `out/<experiment>/…` below refer
  to `evidence/<experiment>/…`.
- The two `chrome://gpu` dumps are `evidence/chrome-gpu-ozone-*.txt`.
- `scripts/run-all.sh` (see [README.md](README.md)) regenerates everything into
  the git-ignored `out/`.

## Summary

| # | Question | Verdict |
|---|---|---|
| 1 | dmabufs from `OnAcceleratedPaint` | **Partial.** Yes with CEF on `--ozone-platform=x11` (works while the host GTK app is on Wayland). **No** with `--ozone-platform=wayland` or `headless`: no frames at all. `OnPaint` works everywhere. |
| 2 | `external_message_pump` from a GLib loop | **Yes.** It stays responsive: 60 fps rAF, input round trip ≈ 0.6 ms p50, about 7% of main-thread time inside `CefDoMessageLoopWork`. |
| 3 | WebUSB/HID/Serial/Bluetooth choosers in OSR | **No, not without a CEF patch.** There is no chooser handler in `include/`. The calls fail or return nothing at once, and no UI appears. |
| 4 | Google embedded-browser check | **Inconclusive, but promising.** The page shows the normal "Sign in" identifier page, with no "browser may not be secure" message before credentials. There is no CEF marker in the UA or client hints. The block usually appears after the email step, which wasn't tested. |
| 5 | Input: mouse, wheel, keys, IME in OSR | **Yes.** Every event type reaches the page as a trusted event with the right `key`/`code`, and IME composition behaves exactly like native. |

## 1. Frames: `OnAcceleratedPaint` (dmabuf) and `OnPaint`

### API, from the headers

- `include/internal/cef_types_linux.h`: `cef_accelerated_paint_info_t` holds
  `planes[kAcceleratedPaintMaxPlanes=4]` (each with `stride`, `offset`, `size`
  and `fd`), plus `plane_count`, `modifier` (uint64 DRM modifier), `format`
  (`cef_color_type_t`) and `extra`.
- `include/internal/cef_types_osr.h`: `extra` (`cef_accelerated_paint_info_common_t`) holds
  `timestamp`, `coded_size`, `visible_rect`, `content_rect`, `source_size`,
  `capture_update_rect` (the damage rect), `region_capture_rect` and
  `capture_counter`.
- `include/cef_render_handler.h` (doc comment on `OnAcceleratedPaint`) says the
  frames come from a pool, and that the handle "cannot be cached and cannot be
  accessed outside of this callback… the contents should be copied to a texture
  owned by the client". **The buffer goes back to CEF's pool when the callback
  returns.**
- The `shared_texture_enabled` comment in `cef_types_linux.h` still says
  "Currently only supported on Windows (D3D11)". That comment is stale; it does
  work on Linux (see below).

### Results

| CEF ozone platform | Host GTK backend | `OnAcceleratedPaint` | Evidence |
|---|---|---|---|
| `wayland` | Wayland | **never called** | `out/paint-ozone-wayland`; GPU process logs `frame_sink_video_capturer_impl.cc:939 Unable to allocate frame for first frame capture: OOM?` |
| `headless` | Wayland | **never called** | same error (`out/paint-ozone-headless`) |
| `x11` (XWayland) | Wayland (GtkGLArea on EGL) | **yes**, imported into the window | `out/paint-ozone-x11` |
| `x11` (XWayland) | X11 (`GDK_BACKEND=x11`, surfaceless EGL) | **yes** | `out/paint-all-x11` |
| none (CEF's default) | Wayland | **never called** | `out/paint-ozone-default`; same OOM error, so CEF auto-selects wayland here |

Fields that arrive with ozone x11 (from `out/paint-ozone-x11/spike.log`):

```
OnAcceleratedPaint #2 type=VIEW dirty_rects=1 since_last=3.2ms
  plane_count=1 format=CEF_COLOR_TYPE_BGRA_8888 (-> DRM ARGB8888) modifier=0x0100000000000001
  plane[0] fd=171 (/dmabuf:) stride=4096 offset=0 size=4755456
  extra: coded_size=947x1161 visible_rect=0,0 947x1161 content_rect=0,0 947x1161
         source_size=947x1161 capture_update_rect=4,300 124x120 timestamp=47935
EGL importable modifiers for AR24 (6): 0x0000000000000000 0x0100000000000001 0x0100000000000002
         0x0100000000000006 0x0100000000000007(ext-only) 0x0100000000000008
CEF modifier 0x0100000000000001 is in the EGL list
  import into EGL/GL: OK
```

What the fields mean:

- **Planes:** 1 plane, a real dmabuf fd (`/proc/self/fd` → `/dmabuf:`).
- **Format:** `CEF_COLOR_TYPE_BGRA_8888`, which is `DRM_FORMAT_ARGB8888` (`AR24`).
- **Modifier:** `0x0100000000000001` = `I915_FORMAT_MOD_X_TILED`.
- **Stride and size:** stride 4096 is the padded row pitch for a 947-px width
  (947×4 = 3788). `size` is the whole buffer.
- **Damage:** `dirtyRects` (one rect per frame here) and
  `extra.capture_update_rect` both carry the real damage, for example
  `dirty_rects=1 [0]=4,300 124x120` for the moving box. A full-view rect comes
  only on the first frame and after a resize.
- **fd lifetime:** fds are not stable. They change frame to frame because of
  the pool; we saw fds 170/171/172/178.
- **Popups:** `<select>` popups arrive as separate `PET_POPUP` dmabufs, for
  example `POPUP dmabuf #1: 300x95 planes=1 stride=1536 modifier=0x0100000000000001`
  after `OnPopupShow(1)` / `OnPopupSize 20,580 300x95`. The embedder composites
  them at that rect.

How the frame was shown:

- The import path is `eglCreateImageKHR(EGL_LINUX_DMA_BUF_EXT, fd/offset/pitch/modifier)`,
  then `glEGLImageTargetTexture2DOES`, then `glBlitFramebuffer` into our own
  texture, then `glFinish`, all inside the callback. On Wayland the window then
  blits that texture.
- `dmabuf-frame*.png` is read back from the imported texture. Colour bands come
  out R, G, B, Y, K in the right order, and the image is the right way up.
  `window-framebuffer.png` is read back from the GtkGLArea framebuffer after
  the blit, so it proves the dmabuf reached the on-screen window.
- GPU copy cost (import + blit + `glFinish`): mean **0.65–0.85 ms**, p95 ≈ 1.25–1.35 ms
  for about 950×1160, across runs (`frames:` line in each `spike.log`).

`OnPaint` fallback (`--spike-no-shared-texture`):

- It works with every ozone platform, including wayland (`out/onpaint-ozone-wayland`).
- The buffer is BGRA, stride = width×4, and the page renders correctly
  (`onpaint-frame*.png`).
- Uploading with `glTexSubImage2D` costs mean **1.6–1.8 ms** per full frame. Browser
  main-thread time inside `CefDoMessageLoopWork` rose to about 17% of wall time
  (vs about 4–7% with dmabufs), because the CPU copy happens on the UI thread.

### The ozone-wayland failure

- `chrome://gpu` under ozone wayland (`out/gpu-ozone-wayland`) shows hardware GL
  (`gl=egl-angle,angle=opengl`, ANGLE on Mesa Iris), and
  `EGL_EXT_image_dma_buf_import(_modifiers)` is present.
- `chrome://gpu` under ozone x11 (`out/gpu-ozone-x11`) has the same GL stack
  (`gl=egl-angle,angle=opengl`, same ANGLE/Mesa). The only differences are a
  few driver workarounds (partial swaps, `GL_MESA_framebuffer_flip_y`) and
  ANGLE feature toggles. So the GL stack isn't the cause; the failure looks
  specific to allocating native-pixmap capture buffers on the ozone
  Wayland/headless surface factories.
- What was tried, none of which helped:
  - `--enable-native-gpu-memory-buffers`;
  - `--spike-no-sandbox`;
  - `--enable-features=WaylandLinuxDrmSyncobj`;
  - `log_severity=INFO` plus `--vmodule=*wayland*=2,*gbm*=2,*video_capture*=2,...`
    (`--spike-log-info`). The release libcef printed no extra lines, so this
    gave no diagnostics.
- I did not find the root cause within the time box. A web search found no
  existing report. Next steps: a debug CEF build, or filing upstream with this
  repro.

**Consequence:** today, zero-copy Blink tabs need CEF to use ozone x11, which
means XWayland must be available on Wayland desktops. Mixing works fine:
Gecko/GTK stays on Wayland while CEF's browser process talks to XWayland only
for its own bookkeeping, since it creates no visible windows in OSR. The only
side effect we saw is harmless GDK noise, `gdk_x11_window_get_xid: assertion
'GDK_IS_X11_WINDOW (window)' failed`, logged by Chromium's in-process GTK.
Without XWayland, fall back to `OnPaint` (the copy path).

## 2. `external_message_pump` on a GLib main loop

Implementation (`src/pump.cc`):

- `OnScheduleMessagePumpWork(delay)` is marshalled to the default
  `GMainContext`: `g_main_context_invoke` from other threads, and `g_idle_add`
  on the main thread, so it never re-enters.
- It keeps one pending `g_timeout`, which a newer request replaces, clamped to
  33 ms. After each call a 33 ms fallback timer is armed. All sources use
  `G_PRIORITY_DEFAULT`.

Results, 14 s on `anim.html` (a rAF animation) with 60 synthetic clicks, CEF on ozone x11 with dmabufs:

| | idle main thread | +8 ms busy work every 16 ms (simulated Gecko) |
|---|---|---|
| schedule requests | 2915, **all with delay ≤ 0**, 99.9% from non-main threads | 2123 |
| request → `CefDoMessageLoopWork` runs | p50 0.015 ms, p99 0.48 ms, max 9.7 ms | p50 0.018, p95 7.5, max 15.8 ms |
| time inside one `CefDoMessageLoopWork` | mean 0.30–0.35, p50 0.02, p99 2.3–3.7, max 11–31 ms | mean 0.49–0.52, p99 10.0, max 32–33 ms |
| total main-thread share | 7.2% | 7.8% |
| input round trip (`SendMouseClickEvent` → page `mousedown` → `OnConsoleMessage`) | p50 **0.55 ms**, p95 1.3, max 4.6 ms | p50 0.69, p95 2.1, max 8.5 ms |
| page rAF rate | 60.0 fps steady | 60.0 fps steady |

How "request → run" is measured: each new request re-arms the timer and resets
its start time. The figure is therefore measured from the *newest* pending
request and slightly understates how long the oldest one waited.

**Long calls.** Every `CefDoMessageLoopWork` call over 5 ms is logged
(`pump: long CefDoMessageLoopWork`).

- The 17–31 ms outliers happen in the first ~1 s (start-up and first load).
- In steady state (`out/pump-idle`, 13 s of animation after load), there were
  **15 calls lasting exactly 10.00–10.01 ms**, about one per second. Their
  timestamps line up roughly with the page's once-a-second `console.log`, but
  that isn't proven.
- The exact 10 ms duration looks like a fixed internal time slice or timed
  wait inside CEF's message-loop iteration, not real work. I didn't trace it.
- On a 120 Hz display a 10 ms block on Gecko's main thread costs a frame.
  Session 4 should confirm the cause in CEF's `CefDoMessageLoopWork`
  implementation, and limit it if possible.

Verdict: **responsive.** Latency is bounded by whatever else the main loop is
doing, just as for any GLib source. The periodic 10 ms calls are the one caveat.

## 3. Device choosers and permission prompts in OSR

**What `include/` offers:**

- A grep of `include/` for `usb|hid|serial|bluetooth|chooser` finds **no
  handler interface** for device choosers. The only matches are:
  - content-setting enum values in `include/internal/cef_types_content_settings.h`:
    `CEF_CONTENT_SETTING_TYPE_USB_GUARD`/`USB_CHOOSER_DATA`,
    `HID_GUARD`/`HID_CHOOSER_DATA`, `SERIAL_GUARD`/`SERIAL_CHOOSER_DATA`,
    `BLUETOOTH_GUARD`/`BLUETOOTH_CHOOSER_DATA`/`BLUETOOTH_SCANNING`;
  - the file chooser (`CefDialogHandler::OnFileDialog`).
- `include/cef_permission_handler.h` has `OnRequestMediaAccessPermission`
  (camera/mic) and `OnShowPermissionPrompt` / `OnDismissPermissionPrompt`.
  The `cef_permission_request_types_t` bits (`include/internal/cef_types.h`,
  `CEF_PERMISSION_TYPE_*`) have no USB/HID/Serial/Bluetooth entries.
- Windowless browsers are always Alloy style (`cef_types_linux.h`,
  `runtime_style`: "Alloy style will always be used if
  |windowless_rendering_enabled| is true"). Chrome style's chooser bubbles are
  therefore not available.
- `CefRequestContext::SetContentSetting` / `SetWebsiteSetting`
  (`include/cef_request_context.h`) can pre-grant *guard* settings. They cannot
  answer a chooser.

**What happens** (`pages/devices.html` on `http://localhost:8765`, a secure
context; each call is triggered by a real synthetic mouse click, so
`userActivation.isActive=true`):

```
RESULT probe: {"secure":true,"usb":true,"hid":true,"serial":true,"bluetooth":false}
RESULT usb.getDevices: 0 devices / hid.getDevices: 0 devices / serial.getPorts: 0 ports
RESULT usb: REJECTED after 1ms: NotFoundError: Failed to execute 'requestDevice' on 'USB': No device selected.
RESULT hid: RESOLVED after 1ms: []
RESULT serial: REJECTED after 1ms: NotFoundError: Failed to execute 'requestPort' on 'Serial': No port selected by the user.
RESULT bluetooth: THREW TypeError: Cannot read properties of undefined (reading 'requestDevice')
```

With `--enable-experimental-web-platform-features` (`out/devices-btflag`):

```
RESULT bluetooth.getAvailability: true
RESULT bluetooth: REJECTED after 6ms: NotFoundError: User cancelled the requestDevice() chooser.
```

What this shows:

- None of the CEF permission callbacks fired.
- Every chooser is answered within 1–6 ms as "no device selected / user
  cancelled". That is far too fast for any UI to have been shown, and none
  was seen. The GTK toplevel count in the browser process also stayed at its
  baseline.
- `navigator.bluetooth` is undefined unless
  `--enable-experimental-web-platform-features` is set. The console then
  warns "Web Bluetooth is experimental on this platform". Stock Chrome on
  Linux also gates Web Bluetooth behind a flag, so this is Chromium-on-Linux
  behaviour, not something CEF removes.

**Verdict:** go/no-go check #1 needs a **CEF source patch**, so CEF must be
built from source. A rough sketch, not yet checked against the Chromium 158
source:

- Add a `CefDeviceChooserHandler` (or extend `CefPermissionHandler`).
- Have it forward the content-layer chooser hooks to the client, with a device
  list and a select/cancel callback. In recent Chromium these are roughly:
  - the `UsbDelegate` / `HidDelegate` / `SerialDelegate` `RunChooser` methods;
  - `WebContentsDelegate::RunBluetoothChooser` / `ShowBluetoothScanningPrompt`.
- Alloy currently implements these delegates by cancelling. The client needs:

- a device list (id and name, plus vendor/product for USB/HID, and an
  "updated" event for Bluetooth scanning);
- a select(id) / cancel() callback;
- persistence through the existing `*_CHOOSER_DATA` website settings.

Some of the plumbing already exists in Chromium. On Linux, Bluetooth also needs
the experimental Web Bluetooth gate opened (a switch, or a patch to enable it by
default).

## 4. Google embedded-browser check

**Setup:**

- `https://accounts.google.com/`, no remote-debugging port (none is
  configured), cookies empty (fresh cache), Alloy OSR, dmabuf path.
- Two runs (`out/google-defaultua`, `out/google-explicitua`):
  - CEF's default UA, which already equals stock Chrome's reduced UA:
    `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36`;
  - the same string set explicitly via `CefSettings.user_agent`.
- No credentials were typed.

**What the page shows** (both runs):

- It redirects to `/v3/signin/identifier?...flowName=GlifWebSignIn`, titled
  "Sign in - Google Accounts".
- Visible text: "Sign in / Use your Google Account / Email or phone / Forgot
  email? / Not your computer? Use Guest mode… / Next / Create account".
- Screenshot: `google-*/dmabuf-google-accounts.png`, in the dark theme from the
  system preference.
- There is **no** "This browser or app may not be secure" message on the first
  page.

**UA and client hints** (`out/ua-default`, request headers echoed by `/headers`):

```
User-Agent: Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36
sec-ch-ua: "Not.A/Brand";v="24", "Chromium";v="158"
sec-ch-ua-platform: "Linux"
JS: fullVersionList=[Not.A/Brand 24.0.0.0, Chromium 158.0.8127.108], uaFullVersion=158.0.8127.108,
    architecture=x86, bitness=64, platformVersion="", webdriver=false, vendor="Google Inc.",
    plugins=5, pdfViewerEnabled=true, window.chrome={loadTimes,csi,app}
```

- **No CEF marker** in the UA, the `Sec-CH-UA` headers or `userAgentData`.
- The brands are those of plain Chromium (no "Google Chrome" brand), like any
  Chromium build.
- `platformVersion` is empty.

**Finding: don't set `CefSettings.user_agent`.** With the UA set explicitly,
even to the identical string, the high-entropy hints come back **empty**:

```
architecture:"", bitness:"", fullVersionList:[], uaFullVersion:"", formFactors:[]
```

A real Chrome never reports empty hints, so that inconsistency is an easy
embedded-browser signal. Leave the default UA alone. If it must change, use a
path that also sets UA metadata. CEF has no public API for that; it would mean
a CDP `Emulation.setUserAgentOverride` with `userAgentMetadata` per browser, or
a patch.

**Verdict:** the Tier 1 first page loads cleanly. Detection is known to happen
**after the email step**, so this stays **inconclusive** until the user tries a
real sign-in:

```bash
build/Release/cef_spike --spike-url=https://accounts.google.com/ --ozone-platform=x11
```

That opens an interactive window (keyboard and mouse forwarded) where the user
can type their own email. Record whether "Couldn't sign you in / This browser
or app may not be secure" appears after "Next".

## 5. Input in off-screen mode

From `out/input/spike.log` (`pages/input.html`; all events injected with the classic `CefBrowserHost` APIs):

- **Mouse:**
  - `SendMouseMoveEvent` + `SendMouseClickEvent` produce `mousedown 150 60 button=0 target=text trusted=true`,
    then `focus`, then `click`.
  - Hover gives `mouseenter`/`mouseleave`, and `OnCursorChange` reports the cursor type.
  - Clicking `<select>` opens a `PET_POPUP`.
- **Wheel:** `SendMouseWheelEvent(dy=-360)` produces `wheel deltaY=360 deltaMode=0`
  and a smooth scroll to `scrollTop=300`.
- **Keys:**
  - Each character is `RAWKEYDOWN` + `CHAR` + `KEYUP`, with `windows_key_code`
    (VK) and `native_key_code` (the XKB keycode from `gdk_keymap_get_entries_for_keyval`).
  - This gives `keydown key=H code=KeyH keyCode=72 trusted=true`, then
    `beforeinput`/`input insertText`; the field value is "Hi Dhanya".
  - Backspace (`deleteContentBackward`) and ArrowLeft (selection moves) work.
  - **DOM `code` comes from `native_key_code`**; send a correct XKB keycode or `code` is empty.
- **IME:** `ImeSetComposition("に"→"にほ"→"にほん")` produces `compositionstart`, then
  `compositionupdate`, then `input insertCompositionText` with the underline
  drawn (`input/dmabuf-ime-composing.png`).
  - `OnImeCompositionRangeChanged` reports per-character caret rects such as
    `[24,130 20x23] [44,130 20x23] ...`, which is what the IME candidate
    window position needs.
  - `ImeCommitText("日本")` produces `compositionend "日本"`.
  - `ImeFinishComposingText` keeps "ご".
  - `ImeCancelComposition` removes "xx".
  - Final value: `"日本ご"`, exactly as expected.
- `OnVirtualKeyboardRequested` fires on text-field focus changes (mode 0/1), a
  usable "a text input is focused" signal for enabling the GTK IM context.

The interactive path (real GTK events, with `GtkIMContext` preedit/commit
mapped to `ImeSetComposition`/`ImeCommitText`) is wired up in `src/main.cc`,
but this session couldn't drive real GTK input, so it is **unverified**. No
fcitx5/IBus engine was running either. It needs a manual pass.

CEF 158 also adds portable input APIs:
`SendKeyboardEvent(CefKeyboardInputEvent)`, `SendMouseEvent`, `SendWheelEvent`
and `SendGestureEvent` (`include/cef_browser.h`, `added=15800`). They take a
DOM `code`/`key` directly, which suits session 2's
`sendKey(type,key,code,keyCode,text,...)` better than VK + XKB keycodes. I
didn't test them.

## Sandbox and process notes

- **Sandbox:** enabled, without a setuid `chrome-sandbox`. `chrome://sandbox`
  reports "Layer 1 Sandbox: Namespace; PID/Network namespaces: Yes;
  Seccomp-BPF: Yes … You are adequately sandboxed." This relies on
  unprivileged user namespaces (`kernel.unprivileged_userns_clone=1` here).
  Distros that restrict them (Ubuntu 24.04+ AppArmor) need either the setuid
  helper or an AppArmor profile.
- `chrome://gpu` shows "Sandboxed: false" for the GPU process, which is
  Chromium's default on Linux.
- **Stack-protector crash (fixed in the spike):** subprocesses forked from the
  zygote get a new stack canary (`--change-stack-guard-on-fork`). Returning
  from `main()` after `CefExecuteProcess` then aborts with
  `*** stack smashing detected ***` (two processes per run). The fix is to
  `_exit(code)` when `CefExecuteProcess` returns ≥ 0; `--change-stack-guard-on-fork=disable`
  also silences it. **`dhanya-cef-helper` must do the same.**
- **Gecko and Chromium both load GTK:** Chromium logs
  `gtk_disable_setlocale() must be called before gtk_init()` because the host
  already initialized GTK3. It was harmless here.
- **Process model:** one browser process (our binary, GTK + CEF UI thread on
  main). The children are 2 zygotes, the GPU process, the network service,
  the storage service and renderers, all re-executing the same binary.

## Recommendations

### For session 4 (CEF backend, build integration, runtime init)

1. **Pin `158.0.7+g8900448+chromium-158.0.8127.108`** (SHA-1 above) unless you
   need newer. The spike's `scripts/fetch-cef.sh` shows the download/verify
   steps.
2. **Plan for a CEF source build** if device choosers stay in scope (§3). The
   binary distribution can't expose them.
3. **Runtime init that worked here:**
   - `windowless_rendering_enabled=1`, `external_message_pump=1`,
     `multi_threaded_message_loop=0`, sandbox on;
   - a dedicated `root_cache_path` per profile;
   - `CefWindowInfo::SetAsWindowless(0)` + `shared_texture_enabled=1`;
   - `windowless_frame_rate=60`;
   - an opaque `background_color` (otherwise frames are transparent).
4. **Pass `--ozone-platform=x11`** to CEF when `DISPLAY` is set, even if Gecko
   is on Wayland (§1). When there is no XWayland, use `shared_texture_enabled=0`
   and the `OnPaint` copy path. Re-test ozone wayland on each CEF bump.
5. **Pump:** post `CefDoMessageLoopWork` through Gecko's main-thread event
   queue, coalescing to one pending task (requests are nearly always
   `delay ≤ 0` and arrive from other threads). Keep a ≤ 33 ms fallback timer
   and never re-enter. Expect:
   - about 6–7% main-thread time with one animating tab;
   - up to 30 ms stalls during start-up and loads;
   - about one call per second blocking exactly 10 ms in steady state. Find
     out why (§2).
6. **`dhanya-cef-helper`:** call `_exit()` after `CefExecuteProcess` (see
   Sandbox). Keep the namespace sandbox. Document the user-namespace
   requirement.
7. **Don't set `CefSettings.user_agent`** (§4).
8. **Input:** use `CefBrowserHost::SendKeyEvent` with correct `native_key_code`
   (XKB keycode) or the 158 `SendKeyboardEvent` (DOM code/key). Map GTK IM
   preedit/commit to `ImeSetComposition`/`ImeCommitText`, and use
   `OnImeCompositionRangeChanged` rects to place the candidate window.

### For compositing (M2, `ZenEngineSurface`)

1. The spec's "release a buffer back to the engine only after WebRender has
   finished with it" **is not possible with CEF.** The buffer must be done
   with when `OnAcceleratedPaint` returns. So `ZenEngineSurface` needs a
   **GPU→GPU copy inside the callback** into its own buffer, a small ring of
   2–3 `DMABufSurface`s, and WebRender then gets those. On Iris Xe at about
   1 Mpx this costs about 0.7 ms with `glFinish`. Use a fence
   (`EGL_ANDROID_native_fence_sync` / implicit sync) instead of `glFinish` in
   the real thing. The fds are only valid during the callback; `dup()` them
   only if the import happens synchronously within it.
2. **Format negotiation:** CEF produces `AR24` (`CEF_COLOR_TYPE_BGRA_8888`)
   with `I915_FORMAT_MOD_X_TILED` here, one plane. Check the modifier against
   `eglQueryDmaBufModifiersEXT` on Gecko's EGL display (the spike logs this
   check). It matched on Intel; NVIDIA is untested. Treat it as opaque and
   pass all four planes' fd/offset/stride plus the modifier to EGL.
3. Use `dirtyRects` / `extra.capture_update_rect` for damage, `extra.coded_size`
   for buffer size and `visible_rect` for the crop.
4. Composite `PET_POPUP` buffers (`<select>` dropdowns) as a second layer at
   the `OnPopupSize` rect.
5. Keep the `OnPaint` path as a supported fallback (no XWayland, driver
   mismatches). It costs about 1.6–1.8 ms per frame for the upload and roughly
   triples CEF's main-thread share.

## Not done or not verified

- A real X11 session (only XWayland was available).
- NVIDIA (the dGPU was inactive).
- A real IME engine (fcitx5/IBus) through `GtkIMContext`.
- Sign-in past Google's email step (left for the user).
- The root cause of the ozone-wayland frame allocation failure.
- The new CEF 158 portable input APIs.
- HiDPI / fractional scale: the spike passes GTK's integer scale factor as
  `device_scale_factor`, but it ran only at scale 1.
