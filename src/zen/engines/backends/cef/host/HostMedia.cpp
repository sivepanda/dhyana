/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "HostMedia.h"

#include <algorithm>
#include <string>
#include <vector>

#include "DhanyaHostProtocol.h"
#include "HostCommon.h"
#include "HostView.h"
#include "MediaMessages.h"
#include "include/cef_frame.h"
#include "include/cef_values.h"

namespace dhanya {

namespace {

// Chromium's prefs::kEnableEncryptedMedia ("Sites can play protected
// content"). When false, KeySystemConfigSelector refuses every key system
// but ClearKey. Pages see the change without a restart.
const char kEmePref[] = "webkit.webprefs.encrypted_media_enabled";

bool gGlobalReady = false;
bool gFlagsKnown = false;

void ApplyToGlobal() {
  if (gGlobalReady && gFlagsKnown) {
    ApplyEmePref(CefRequestContext::GetGlobalContext());
  }
}

class MediaContextHandler final : public CefRequestContextHandler {
 public:
  void OnRequestContextInitialized(
      CefRefPtr<CefRequestContext> aContext) override {
    ApplyEmePref(aContext);
  }
  IMPLEMENT_REFCOUNTING(MediaContextHandler);
};

}  // namespace

void ApplyEmePref(CefRefPtr<CefRequestContext> aContext) {
  // Written every time: the profile on disk keeps the last value.
  bool allow = (gConfig.geckoFlags & DHANYA_GECKO_ALLOW_EME) != 0;
  CefRefPtr<CefValue> value = CefValue::Create();
  value->SetBool(allow);
  CefString error;
  if (!aContext->SetPreference(kEmePref, value, error)) {
    Log(0, "could not turn protected content %s: %s", allow ? "on" : "off",
        error.ToString().c_str());
  } else {
    Log(1, "protected content %s", allow ? "on" : "off");
  }
}

CefRefPtr<CefRequestContextHandler> NewMediaContextHandler() {
  return new MediaContextHandler();
}

void OnGlobalContextReady() {
  gGlobalReady = true;
  ApplyToGlobal();
}

void OnGeckoFlagsKnown() {
  gFlagsKnown = true;
  ApplyToGlobal();
}

bool HandleMediaProcessMessage(uint32_t aViewId, CefRefPtr<CefFrame> aFrame,
                               CefRefPtr<CefProcessMessage> aMessage) {
  if (aMessage->GetName() != kEmeBlockedMessage) return false;
  // The renderer may be compromised: accept only the systems we know.
  std::string system = aMessage->GetArgumentList()->GetString(0).ToString();
  if (!IsReportedKeySystem(system)) return true;
  std::string url = aFrame ? aFrame->GetURL().ToString() : std::string();
  if (url.size() > DHANYA_EME_MAX_URL) url.clear();
  DhanyaEmeBlocked body{aFrame && aFrame->IsMain() ? 1u : 0u};
  Log(1, "view %u: page can't have %s", aViewId, system.c_str());
  Msg(DHANYA_MSG_EME_BLOCKED, aViewId).Struct(body).Str(system).Str(url).Send();
  return true;
}

// --- Media session (HostView's part)

#ifdef CEF_HAS_MEDIA_SESSION

static_assert(int(CEF_MEDIA_SESSION_ACTION_PLAY) == int(DHANYA_MEDIA_PLAY) &&
              int(CEF_MEDIA_SESSION_ACTION_SEEK_TO) == int(DHANYA_MEDIA_SEEK_TO) &&
              int(CEF_MEDIA_SESSION_ACTION_NUM_VALUES) == int(DHANYA_MEDIA_ACTION_COUNT));

namespace {

// At most aMax bytes, cut on a UTF-8 character boundary.
std::string Capped(std::string aStr, size_t aMax) {
  if (aStr.size() > aMax) {
    size_t n = aMax;
    while (n > 0 && (uint8_t(aStr[n]) & 0xC0) == 0x80) --n;
    aStr.resize(n);
  }
  return aStr;
}

struct Artwork {
  std::string src, type, sizes;
  int64_t area = 0;
};

// Longest side of the image sent to Gecko (desktop media controls are small).
constexpr uint32_t kMaxArtworkSide = 512;

bool IsArtworkScheme(const std::string& aUrl) {
  for (const char* s : {"https:", "http:", "data:", "blob:"}) {
    if (aUrl.rfind(s, 0) == 0) return true;
  }
  return false;
}

class ArtworkDownload : public CefDownloadImageCallback {
 public:
  explicit ArtworkDownload(CefRefPtr<HostView> aView) : mView(aView) {}
  void OnDownloadImageFinished(const CefString& aUrl, int,
                               CefRefPtr<CefImage> aImage) override {
    mView->OnArtwork(aUrl, aImage);
  }

 private:
  CefRefPtr<HostView> mView;
  IMPLEMENT_REFCOUNTING(ArtworkDownload);
};

}  // namespace

void HostView::OnAudibleStateChange(CefRefPtr<CefBrowser>, bool aAudible) {
  if (!Live()) return;
  Msg(DHANYA_MSG_AUDIO, mViewId).Struct(DhanyaBool{uint32_t(aAudible)}).Send();
}

void HostView::OnMediaSessionChange(CefRefPtr<CefBrowser>,
                                    CefRefPtr<CefDictionaryValue> aState) {
  if (!Live() || mInspectedId) return;
  DhanyaMediaSession s{};
  if (aState->GetBool("controllable")) s.flags |= DHANYA_MEDIA_CONTROLLABLE;
  if (aState->GetBool("playing")) s.flags |= DHANYA_MEDIA_PLAYING;
  s.actions = uint32_t(aState->GetInt("actions"));
  if (CefRefPtr<CefDictionaryValue> p = aState->HasKey("position")
                                            ? aState->GetDictionary("position")
                                            : nullptr) {
    s.flags |= DHANYA_MEDIA_HAS_POSITION;
    s.duration = p->GetDouble("duration");
    s.position = p->GetDouble("position");
    s.rate = p->GetDouble("rate");
  }
  std::vector<Artwork> images;
  CefRefPtr<CefListValue> list = aState->GetList("artwork");
  for (size_t i = 0; list && i < list->GetSize() &&
                     images.size() < DHANYA_MEDIA_MAX_ARTWORK;
       ++i) {
    CefRefPtr<CefDictionaryValue> d = list->GetDictionary(i);
    if (!d) continue;
    Artwork a{d->GetString("src"), d->GetString("type"), ""};
    if (a.src.size() > DHANYA_MEDIA_MAX_URL || !IsArtworkScheme(a.src)) {
      continue;
    }
    int w = d->GetInt("width"), h = d->GetInt("height");
    if (w > 0 && h > 0) {
      a.sizes = std::to_string(w) + "x" + std::to_string(h);
      a.area = int64_t(w) * h;
    }
    a.type = Capped(a.type, 64);
    images.push_back(std::move(a));
  }
  // The largest first: that one is downloaded.
  std::stable_sort(
      images.begin(), images.end(),
      [](const Artwork& a, const Artwork& b) { return a.area > b.area; });
  s.artworkCount = uint32_t(images.size());
  Msg msg(DHANYA_MSG_MEDIA_SESSION, mViewId);
  msg.Struct(s);
  for (const char* key : {"title", "artist", "album"}) {
    msg.Str(Capped(aState->GetString(key), DHANYA_MEDIA_MAX_TEXT));
  }
  for (const Artwork& a : images) msg.Str(a.src).Str(a.type).Str(a.sizes);
  msg.Send();

  std::string url = images.empty() ? "" : images[0].src;
  if (url == mArtworkUrl) return;
  mArtworkUrl = url;
  if (!url.empty()) {
    mBrowser->GetHost()->DownloadImage(url, false, kMaxArtworkSide, false,
                                       new ArtworkDownload(this));
  }
}

void HostView::OnArtwork(const std::string& aUrl, CefRefPtr<CefImage> aImage) {
  if (!Live() || aUrl != mArtworkUrl) return;  // another track by now
  int w = 0, h = 0;
  CefRefPtr<CefBinaryValue> pixels =
      aImage && !aImage->IsEmpty()
          ? aImage->GetAsBitmap(1.0f, CEF_COLOR_TYPE_BGRA_8888,
                                CEF_ALPHA_TYPE_PREMULTIPLIED, w, h)
          : nullptr;
  if (!pixels || w <= 0 || h <= 0 ||
      pixels->GetSize() < size_t(w) * size_t(h) * 4) {
    Log(1, "view %u: no artwork", mViewId);
    return;
  }
  mArtwork.Release();
  mArtwork.Paint(pixels->GetRawData(), w, h, {IRect{0, 0, w, h}});
}

void HostView::MediaAction(const DhanyaMediaAction& aMsg) {
  if (!mBrowser || aMsg.action >= DHANYA_MEDIA_ACTION_COUNT) return;
  mBrowser->GetHost()->SendMediaSessionAction(
      static_cast<cef_media_session_action_t>(aMsg.action), aMsg.value);
}

#else
void HostView::MediaAction(const DhanyaMediaAction&) {}
void HostView::OnArtwork(const std::string&, CefRefPtr<CefImage>) {}
#endif  // CEF_HAS_MEDIA_SESSION

// --- Picture-in-picture (HostView's part)

#ifdef CEF_HAS_OSR_PICTURE_IN_PICTURE

bool HostView::IsPictureInPictureSupported(CefRefPtr<CefBrowser>) {
  return !mInspectedId && (gConfig.geckoFlags & DHANYA_GECKO_PIP) != 0;
}

void HostView::OnPictureInPictureChange(CefRefPtr<CefBrowser>, bool aActive,
                                        bool aPlaying,
                                        const CefSize& aVideoSize) {
  // Gone from Gecko's point of view, but the memory must go either way.
  if (!aActive) mPip.Release();
  if (!Live()) return;
  DhanyaPipState s{uint32_t(aActive), uint32_t(aPlaying),
                   uint32_t(aVideoSize.width > 0 ? aVideoSize.width : 0),
                   uint32_t(aVideoSize.height > 0 ? aVideoSize.height : 0)};
  Msg(DHANYA_MSG_PIP_STATE, mViewId).Struct(s).Send();
}

void HostView::OnPictureInPicturePaint(CefRefPtr<CefBrowser>,
                                       const void* aBuffer, int aW, int aH) {
  if (Live()) mPip.Paint(aBuffer, aW, aH, {IRect{0, 0, aW, aH}});
}

void HostView::PipEnter(const DhanyaPipEnter& aMsg) {
  if (!mBrowser) return;
  mBrowser->GetHost()->EnterPictureInPictureAt(
      CefPoint(int(aMsg.x), int(aMsg.y)));
}

void HostView::PipSize(const DhanyaPipSize& aMsg) {
  // Larger than any screen: don't let it ask for gigabytes.
  constexpr uint32_t kMax = 8192;
  if (!mBrowser || !aMsg.width || !aMsg.height || aMsg.width > kMax ||
      aMsg.height > kMax) {
    return;
  }
  mBrowser->GetHost()->SetPictureInPictureSize(
      CefSize(int(aMsg.width), int(aMsg.height)));
}

void HostView::PipCommand(const DhanyaPipCommand& aMsg) {
  if (!mBrowser) return;
  auto host = mBrowser->GetHost();
  if (aMsg.command == DHANYA_PIP_TOGGLE_PLAYBACK) {
    host->TogglePictureInPicturePlayback();
  } else if (aMsg.command == DHANYA_PIP_CLOSE ||
             aMsg.command == DHANYA_PIP_CLOSE_AND_PAUSE) {
    host->ClosePictureInPicture(aMsg.command == DHANYA_PIP_CLOSE_AND_PAUSE);
  }
}

#else
void HostView::PipEnter(const DhanyaPipEnter&) {}
void HostView::PipSize(const DhanyaPipSize&) {}
void HostView::PipCommand(const DhanyaPipCommand&) {}
#endif  // CEF_HAS_OSR_PICTURE_IN_PICTURE

}  // namespace dhanya
