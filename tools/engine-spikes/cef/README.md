# CEF off-screen rendering spike (M0)

A small standalone C++ app, outside the Dhyana (Firefox-based) build, that answers the
M0 go/no-go questions for CEF windowless rendering on Linux. Results are in
[REPORT.md](REPORT.md).

What it does:

- Opens a GTK3 window and runs the GLib main loop (`gtk_main`), the way
  Gecko's widget/gtk does.
- Starts CEF with `windowless_rendering_enabled`, `external_message_pump` and
  `shared_texture_enabled` (or `OnPaint` with `--spike-no-shared-texture`).
- Imports each `OnAcceleratedPaint` dmabuf into EGL (`EGL_LINUX_DMA_BUF_EXT`),
  copies it on the GPU into a texture it owns, and blits that into the window.
  On Wayland this happens in the `GtkGLArea`'s own EGL context. On X11 GTK3 is
  GLX-only, so it uses a surfaceless EGL context and shows a readback.
- Forwards GTK mouse, wheel, key and `GtkIMContext` (preedit/commit) events to
  CEF, so you can also use it by hand.
- Runs scripted scenarios (`--spike-script=…`) that log to `out/<run>/spike.log`
  and save PNGs read back from the imported texture.

## Layout

```
CMakeLists.txt        standalone CMake project (uses the CEF distribution's cmake/)
src/main.cc           GTK window, input/IME forwarding, CEF init
src/pump.cc           OnScheduleMessagePumpWork -> GLib -> CefDoMessageLoopWork, with stats
src/gl_import.cc      dmabuf -> EGLImage -> GL texture; OnPaint upload; PNG dumps
src/client.cc         CefClient: render/permission/dialog/display handlers, logging
src/scripts.cc        scripted scenarios: paint, pump, input, devices, ua, google, gpu
pages/                local test pages (served from http://localhost, a secure context)
scripts/fetch-cef.sh  download + verify the pinned CEF minimal distribution
scripts/serve.py      static server for pages/, plus /headers to echo request headers
scripts/run-all.sh    re-run every experiment into out/ (git-ignored)
evidence/             committed logs + PNGs from the runs quoted in REPORT.md
third_party/          CEF binary distribution (git-ignored)
```

## Build

Needs CMake ≥ 3.21, Ninja, a C++20 compiler, and development packages for
GTK 3, libepoxy, libdrm and gdk-pixbuf. Run these from the repository root:

```bash
tools/engine-spikes/cef/scripts/fetch-cef.sh
```

```bash
cmake -S tools/engine-spikes/cef -B tools/engine-spikes/cef/build -G Ninja
```

```bash
ninja -C tools/engine-spikes/cef/build
```

`fetch-cef.sh` downloads `cef_binary_158.0.7+g8900448+chromium-158.0.8127.108_linux64_minimal`
(~340 MB) from cef-builds.spotifycdn.com, checks its SHA-1, and unpacks it to
`third_party/` with a `third_party/cef` symlink. The binary and the CEF runtime
files end up in `build/Release/`. `chrome-sandbox` is not made setuid; the
namespace sandbox is used instead (see REPORT.md).

## Run

Run the rest from `tools/engine-spikes/cef`. Start the page server:

```bash
python3 -I scripts/serve.py 8765
```

Interactive, dmabuf path, CEF on X11/XWayland (the configuration that delivers dmabufs, see the report):

```bash
build/Release/cef_spike --spike-url=http://localhost:8765/input.html --ozone-platform=x11
```

Run all the scripted experiments. This opens several short-lived windows and writes `out/<experiment>/`:

```bash
scripts/run-all.sh
```

Options (all prefixed `--spike-` so they don't clash with Chromium switches;
any other switch, such as `--ozone-platform=…`, goes to Chromium):

| Option | Meaning |
|---|---|
| `--spike-url=URL` | page to load |
| `--spike-script=NAME` | `paint`, `pump`, `input`, `devices`, `ua`, `google`, `gpu` (dumps `chrome://gpu` / `chrome://sandbox` text) |
| `--spike-out=DIR` | output directory (default `out`); the CEF cache goes in `DIR/cache` |
| `--spike-no-shared-texture` | use `OnPaint` (CPU BGRA buffer) instead of `OnAcceleratedPaint` |
| `--spike-ua=STRING` | set `CefSettings.user_agent` |
| `--spike-busy-ms=N` | burn N ms of main-thread time every 16 ms (simulated Gecko load) |
| `--spike-fps=N` | `windowless_frame_rate` (default 60) |
| `--spike-size=WxH` | initial window size |
| `--spike-duration=S` | quit after S seconds |
| `--spike-dump-frames=N` | PNGs of the first N frames per path (default 2) |
| `--spike-no-sandbox` | `CefSettings.no_sandbox = true` |

Each run writes `spike.log` (timestamped in ms), `cef_debug.log` (Chromium
warnings), and PNGs: `dmabuf-*.png` are read back from the GL texture the
dmabuf was imported into, `onpaint-*.png` come from the CPU buffer, and
`window-framebuffer.png` / `window-cairo.png` show what was drawn in the window.
