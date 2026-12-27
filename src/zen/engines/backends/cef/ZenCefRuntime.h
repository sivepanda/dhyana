/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef mozilla_zen_ZenCefRuntime_h
#define mozilla_zen_ZenCefRuntime_h

#include "nsError.h"
#include "nsIFile.h"
#include "nsStringFwd.h"

namespace mozilla::zen {

// Facts about the installed CEF runtime. Nothing here loads CEF: CEF's
// browser process runs in dhyana-cef-host (see HOST_PROTOCOL.md), which
// CefBackend starts on the first Blink tab. libxul never maps libcef.so.
class ZenCefRuntime final {
 public:
  // True if dist/bin/engines/blink/ holds dhyana-cef-host, libcef.so and
  // dhyana-cef-helper. Cheap: a few stat() calls.
  static bool IsAvailable();

  // The CEF version this build pins (engines.json), e.g.
  // "158.0.7+g8900448+chromium-158.0.8127.108".
  static void GetVersion(nsACString& aVersion);

  // Directory holding the host, libcef, the helper and CEF's resources.
  static nsresult GetEngineDir(nsIFile** aDir);

  // Path of dhyana-cef-host. DHYANA_CEF_HOST in the environment overrides
  // it (for running a host from another build).
  static nsresult GetHostPath(nsACString& aPath);

  // "x11" or "headless": the --ozone the host runs CEF with. dmabuf frames
  // (OnAcceleratedPaint) only work on x11, also when Gecko is on Wayland
  // (through XWayland); headless Gecko or no DISPLAY means headless.
  static const char* OzonePlatform();

  // Whether the host can deliver dmabuf frames (OzonePlatform() == "x11").
  static bool SupportsSharedTexture();

  // The DRM render node Gecko draws with; the host opens no other card.
  // DHYANA_CEF_RENDER_NODE overrides it. Empty if Gecko has none, or
  // without an X display. Main thread.
  static void GetRenderNode(nsACString& aNode);

  // Whether Blink tabs decode video on that node: where Gecko does so itself,
  // unless zen.engines.blink.hardware-video is off.
  static bool UseHardwareVideo();

  // The frame rate CEF renders a view at: aDisplayHz (the refresh rate of
  // the view's screen) if known, else the primary screen's, else 60.
  // DHYANA_CEF_FRAME_RATE overrides it. Clamped to 30..240.
  static uint32_t FrameRate(double aDisplayHz);

  // Where GPU (dmabuf) frames are known to work, for their default: Gecko on
  // Wayland and a Mesa driver. Otherwise sets aWhyNot.
  static bool IsTestedForSharedTextures(const char** aWhyNot);
};

}  // namespace mozilla::zen

#endif  // mozilla_zen_ZenCefRuntime_h
