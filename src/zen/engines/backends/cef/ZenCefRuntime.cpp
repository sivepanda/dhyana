/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "mozilla/zen/ZenCefRuntime.h"

#include <stdlib.h>

#include <algorithm>
#include <cmath>
#include <string.h>

#include "gfxPlatform.h"

#include "mozilla/Components.h"
#include "mozilla/Preferences.h"
#include "mozilla/WidgetUtilsGtk.h"
#include "mozilla/gfx/gfxVars.h"
#include "mozilla/widget/Screen.h"
#include "nsIGfxInfo.h"
#include "mozilla/widget/ScreenManager.h"
#include "nsAppDirectoryServiceDefs.h"
#include "nsCOMPtr.h"
#include "nsDirectoryServiceDefs.h"
#include "nsDirectoryServiceUtils.h"
#include "nsString.h"

#ifndef ZEN_CEF_VERSION
#  define ZEN_CEF_VERSION ""
#endif

namespace mozilla::zen {

nsresult ZenCefRuntime::GetEngineDir(nsIFile** aDir) {
  nsCOMPtr<nsIFile> dir;
  nsresult rv = NS_GetSpecialDirectory(NS_GRE_DIR, getter_AddRefs(dir));
  NS_ENSURE_SUCCESS(rv, rv);
  NS_ENSURE_SUCCESS(rv = dir->AppendNative("engines"_ns), rv);
  NS_ENSURE_SUCCESS(rv = dir->AppendNative("blink"_ns), rv);
  dir.forget(aDir);
  return NS_OK;
}

static bool HasFile(nsIFile* aDir, const nsACString& aName) {
  nsCOMPtr<nsIFile> file;
  if (NS_FAILED(aDir->Clone(getter_AddRefs(file))) ||
      NS_FAILED(file->AppendNative(aName))) {
    return false;
  }
  bool exists = false;
  return NS_SUCCEEDED(file->Exists(&exists)) && exists;
}

bool ZenCefRuntime::IsAvailable() {
  if (getenv("DHYANA_CEF_HOST")) {
    return true;
  }
  nsCOMPtr<nsIFile> dir;
  if (NS_FAILED(GetEngineDir(getter_AddRefs(dir)))) {
    return false;
  }
  return HasFile(dir, "dhyana-cef-host"_ns) && HasFile(dir, "libcef.so"_ns) &&
         HasFile(dir, "dhyana-cef-helper"_ns);
}

nsresult ZenCefRuntime::GetHostPath(nsACString& aPath) {
  if (const char* env = getenv("DHYANA_CEF_HOST"); env && *env) {
    aPath.Assign(env);
    return NS_OK;
  }
  nsCOMPtr<nsIFile> dir;
  nsresult rv = GetEngineDir(getter_AddRefs(dir));
  NS_ENSURE_SUCCESS(rv, rv);
  NS_ENSURE_SUCCESS(rv = dir->AppendNative("dhyana-cef-host"_ns), rv);
  return dir->GetNativePath(aPath);
}

void ZenCefRuntime::GetVersion(nsACString& aVersion) {
  aVersion.AssignLiteral(ZEN_CEF_VERSION);
}

const char* ZenCefRuntime::OzonePlatform() {
  if (gfxPlatform::IsHeadless() || !getenv("DISPLAY")) {
    return "headless";
  }
  return "x11";
}

bool ZenCefRuntime::SupportsSharedTexture() {
  return !strcmp(OzonePlatform(), "x11");
}

void ZenCefRuntime::GetRenderNode(nsACString& aNode) {
  aNode.Truncate();
  // Headless, also on a Wayland desktop without Xwayland, Chromium can't share
  // pictures with the card and loses its context when it tries.
  if (strcmp(OzonePlatform(), "x11") != 0) {
    return;
  }
  // As DMABufDevice does.
  for (const char* var : {"DHYANA_CEF_RENDER_NODE", "MOZ_DRM_DEVICE"}) {
    if (const char* env = getenv(var); env && *env) {
      aNode.Assign(env);
      return;
    }
  }
  gfxPlatform::GetPlatform();  // sets gfxVars
  aNode.Assign(gfx::gfxVars::DrmRenderDevice());
}

bool ZenCefRuntime::UseHardwareVideo() {
  if (strcmp(OzonePlatform(), "x11") != 0 ||
      !Preferences::GetBool("zen.engines.blink.hardware-video", true)) {
    return false;
  }
  gfxPlatform::GetPlatform();
  return gfx::gfxVars::CanUseHardwareVideoDecoding();
}

bool ZenCefRuntime::IsTestedForSharedTextures(const char** aWhyNot) {
  if (!mozilla::widget::GdkIsWaylandDisplay()) {
    *aWhyNot = "not tested outside Wayland";
    return false;
  }
  nsAutoString vendor;
  if (nsCOMPtr<nsIGfxInfo> gfxInfo = mozilla::components::GfxInfo::Service()) {
    gfxInfo->GetAdapterDriverVendor(vendor);
  }
  if (vendor.Find(u"mesa"_ns) == kNotFound) {
    *aWhyNot = "not tested outside Mesa drivers";
    return false;
  }
  return true;
}

uint32_t ZenCefRuntime::FrameRate(double aDisplayHz) {
  double hz = aDisplayHz;
  if (const char* env = getenv("DHYANA_CEF_FRAME_RATE"); env && *env) {
    hz = atof(env);
  }
  if (!(hz > 0)) {
    RefPtr<mozilla::widget::Screen> screen =
        mozilla::widget::ScreenManager::GetSingleton().GetPrimaryScreen();
    int32_t rate = 0;
    if (screen && NS_SUCCEEDED(screen->GetRefreshRate(&rate))) {
      hz = rate;
    }
  }
  if (!(hz > 0)) {
    hz = 60;
  }
  return uint32_t(std::clamp(std::lround(hz), 30l, 240l));
}

}  // namespace mozilla::zen
