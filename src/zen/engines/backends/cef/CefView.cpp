/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "CefView.h"

#include "CefAccessibility.h"
#include "CefBackend.h"
#include "CefHostMessages.h"
#include "CefMedia.h"
#include "js/Array.h"
#include "js/PropertyAndElement.h"
#include "jsapi.h"
#include "mozilla/AbstractThread.h"
#include "mozilla/Logging.h"
#include "mozilla/StaticPrefs_media.h"
#include "mozilla/TimeStamp.h"
#include "mozilla/dom/CanvasRenderingContextHelper.h"
#include "mozilla/dom/Document.h"
#include "mozilla/dom/Element.h"
#include "TimeUnits.h"
#include "ImageContainer.h"
#include "VideoFrameContainer.h"
#include "mozilla/dom/HTMLCanvasElement.h"
#include "mozilla/dom/HTMLVideoElement.h"
#include "mozilla/dom/ImageBitmap.h"
#include "mozilla/dom/ImageBitmapRenderingContext.h"
#include "mozilla/dom/Promise.h"
#include "mozilla/dom/ScriptSettings.h"
#include "mozilla/gfx/2D.h"
#include "nsAtom.h"
#include "nsGkAtoms.h"
#include "nsIZenEngineMedia.h"
#include "nsPrintfCString.h"
#include "xpcpublic.h"

namespace zen {

using mozilla::ErrorResult;
using mozilla::dom::AutoJSAPI;
using mozilla::dom::CanvasContextType;
using mozilla::dom::Element;
using mozilla::dom::HTMLCanvasElement;
using mozilla::dom::HTMLVideoElement;
using mozilla::dom::ImageBitmap;
using mozilla::dom::ImageBitmapRenderingContext;
using mozilla::dom::Promise;
using Kind = cefhost::InMessage::Kind;

static bool DefineString(JSContext* aCx, JS::Handle<JSObject*> aObj,
                         const char* aName, const nsAString& aValue) {
  JS::Rooted<JS::Value> v(aCx);
  return xpc::NonVoidStringToJsval(aCx, aValue, &v) &&
         JS_DefineProperty(aCx, aObj, aName, v, JSPROP_ENUMERATE);
}

static bool DefineString(JSContext* aCx, JS::Handle<JSObject*> aObj,
                         const char* aName, const nsACString& aValue) {
  return DefineString(aCx, aObj, aName, NS_ConvertUTF8toUTF16(aValue));
}

static bool DefineValue(JSContext* aCx, JS::Handle<JSObject*> aObj,
                        const char* aName, JS::Value aValue) {
  JS::Rooted<JS::Value> v(aCx, aValue);
  return JS_DefineProperty(aCx, aObj, aName, v, JSPROP_ENUMERATE);
}


static mozilla::LazyLogModule gViewLog("ZenCefHost");
#define VIEW_LOG(...) MOZ_LOG(gViewLog, mozilla::LogLevel::Debug, (__VA_ARGS__))

NS_IMPL_CYCLE_COLLECTION_CLASS(CefView)

NS_IMPL_CYCLE_COLLECTION_TRAVERSE_BEGIN(CefView)
  NS_IMPL_CYCLE_COLLECTION_TRAVERSE(mContext, mDelegate, mDevTools)
  for (auto& canvas : tmp->mCanvas) {
    ImplCycleCollectionTraverse(cb, canvas, "mCanvas", 0);
  }
  NS_IMPL_CYCLE_COLLECTION_TRAVERSE(mVideo)
  if (tmp->mMedia) {
    ImplCycleCollectionTraverse(cb, tmp->mMedia->Controller(), "mMedia", 0);
  }
  if (tmp->mAccessibility) {
    NS_CYCLE_COLLECTION_NOTE_EDGE_NAME(cb, "mAccessibility owner");
    cb.NoteXPCOMChild(tmp->mAccessibility->OwnerElement());
  }
NS_IMPL_CYCLE_COLLECTION_TRAVERSE_END

NS_IMPL_CYCLE_COLLECTION_UNLINK_BEGIN(CefView)
  NS_IMPL_CYCLE_COLLECTION_UNLINK(mContext, mDelegate, mDevTools)
  for (auto& canvas : tmp->mCanvas) {
    canvas = nullptr;
  }
  NS_IMPL_CYCLE_COLLECTION_UNLINK(mVideo)
  tmp->mMedia = nullptr;
  if (RefPtr<CefAccessibility> accessibility = tmp->mAccessibility.forget()) {
    accessibility->Shutdown();
  }
NS_IMPL_CYCLE_COLLECTION_UNLINK_END

NS_IMPL_CYCLE_COLLECTING_ADDREF(CefView)
NS_IMPL_CYCLE_COLLECTING_RELEASE(CefView)

NS_INTERFACE_MAP_BEGIN_CYCLE_COLLECTION(CefView)
  NS_INTERFACE_MAP_ENTRY(nsIZenEngineView)
  NS_INTERFACE_MAP_ENTRY(nsIZenEngineIME)
  NS_INTERFACE_MAP_ENTRY(nsIZenEngineSurface)
  NS_INTERFACE_MAP_ENTRY(nsIZenEngineUIChannel)
  NS_INTERFACE_MAP_ENTRY(nsIZenEngineMedia)
  NS_INTERFACE_MAP_ENTRY_AMBIGUOUS(nsISupports, nsIZenEngineView)
NS_INTERFACE_MAP_END

CefView::CefView(CefBackend* aBackend, uint32_t aId,
                 nsIZenEngineContext* aContext, const nsACString& aInitialURL)
    : mBackend(aBackend),
      mId(aId),
      mContext(aContext),
      mInitialURL(aInitialURL),
      mRequestedURL(aInitialURL) {
  CefAccessibility::Watch(this);
}

CefView::~CefView() {
  CefAccessibility::Unwatch(this);
  if (!mClosed) {
    Close();
  }
}

void CefView::InitState(double aWidth, double aHeight, double aDpr,
                        bool aActive, bool aWantsShared, uint32_t aFrameRate,
                        bool aExternalBeginFrame) {
  mExternalBeginFrame = aExternalBeginFrame;
  mWidth = aWidth;
  mHeight = aHeight;
  mDpr = aDpr;
  mActive = aActive;
  mWantsShared = aWantsShared;
  mFrameRate = aFrameRate;
}

void CefView::SendActive() {
  // CreateView has no "active" field: the host creates the browser hidden
  // and waits for SET_ACTIVE.
  Send(cefhost::SetActive(mId, mActive));
  ArmFirstFrameTimer();
  UpdateVsync();
}

void CefView::UpdateVsync() {
  mBackend->UpdateVsync(mId, mExternalBeginFrame && mActive && Alive());
}

// The dmabuf path
// ---------------

// A shown view's first dmabuf frame must come within this time of its
// browser existing (VIEW_CREATED: the host may still be starting CEF before
// that), or the path is taken as broken (HOST_PROTOCOL.md: EGL can fail to import CEF's
// buffers, and then no frames come at all).
static constexpr uint32_t kFirstFrameTimeoutMs = 3000;
// How often retired slots are checked for release, while any are waiting.
static constexpr uint32_t kReleasePollMs = 4;

void CefView::ArmFirstFrameTimer() {
  if (!mWantsShared || !mCreated || !mActive || mFrameCount || !Alive()) {
    if (mFirstFrameTimer) {
      mFirstFrameTimer->Cancel();
    }
    return;
  }
  if (!mFirstFrameTimer) {
    mFirstFrameTimer = NS_NewTimer();
  }
  if (mFirstFrameTimer) {
    mFirstFrameTimer->InitWithNamedFuncCallback(
        [](nsITimer*, void* aClosure) {
          RefPtr<CefView> self = static_cast<CefView*>(aClosure);
          if (self->Alive() && self->mWantsShared && !self->mFrameCount) {
            self->mBackend->SharedFramesFailed(self, "no first frame");
          }
        },
        this, kFirstFrameTimeoutMs, nsITimer::TYPE_ONE_SHOT,
        "CefView::FirstFrame"_ns);
  }
}

void CefView::CancelTimers() {
  if (mFirstFrameTimer) {
    mFirstFrameTimer->Cancel();
  }
  if (mReleaseTimer) {
    mReleaseTimer->Cancel();
  }
}

void CefView::RetireDmabuf(uint32_t aLayer) {
  uint32_t held = mRetiredDmabufs.Length();
  for (auto& shown : mShownDmabuf) {
    held += shown ? 1 : 0;
  }
  mStats.mMaxHeld = std::max(mStats.mMaxHeld, held);
  if (mShownDmabuf[aLayer]) {
    DmabufSlot slot = mShownDmabuf[aLayer].extract();
    slot.mRetired = mozilla::TimeStamp::Now();
    mRetiredDmabufs.AppendElement(std::move(slot));
  }
}

void CefView::AckReleasedDmabufs() {
  for (size_t i = mRetiredDmabufs.Length(); i-- > 0;) {
    DmabufSlot& retired = mRetiredDmabufs[i];
    // A slot goes back to the host only once nothing uses it: WebRender keeps
    // a replaced frame for the frames still in flight on the GPU (~3 frames),
    // which the ring's size allows for. Acking earlier would let the host
    // overwrite a buffer the GPU may still be reading.
    const double age =
        (mozilla::TimeStamp::Now() - retired.mRetired).ToMilliseconds();
    const bool released = retired.mRing->IsReleased(retired.mSlot);
    if (released) {
      mStats.mRelease.Add(age);
    }
    if (released) {
      Send(cefhost::FrameAck(mId, retired.mLayer, retired.mRing->Generation(),
                             retired.mSlot));
      mRetiredDmabufs.RemoveElementAt(i);
    }
  }
  CheckDmabufStall();
  if (mRetiredDmabufs.IsEmpty() || !Alive()) {
    return;
  }
  if (!mReleaseTimer) {
    mReleaseTimer = NS_NewTimer();
  }
  if (mReleaseTimer) {
    mReleaseTimer->InitWithNamedFuncCallback(
        [](nsITimer*, void* aClosure) {
          RefPtr<CefView> self = static_cast<CefView*>(aClosure);
          self->AckReleasedDmabufs();
        },
        this, kReleasePollMs, nsITimer::TYPE_ONE_SHOT,
        "CefView::ReleaseDmabufs"_ns);
  }
}

void CefView::CheckDmabufStall() {
  const DmabufSlot* shown = mShownDmabuf[cefhost::kLayerMain].ptrOr(nullptr);
  uint32_t held = shown ? 1 : 0;
  for (const auto& retired : mRetiredDmabufs) {
    if (shown && retired.mRing == shown->mRing) {
      ++held;
    }
  }
  if (!shown || !mActive || held < shown->mRing->RingSize()) {
    mAllHeldSince = mozilla::TimeStamp();
    return;
  }
  auto now = mozilla::TimeStamp::Now();
  if (mAllHeldSince.IsNull()) {
    mAllHeldSince = now;
    return;
  }
  // Normally a replaced frame is released within a few frames. A window
  // that isn't being composited (minimized, on another workspace) holds them
  // until it is again, which is fine. If it lasts, let go of what Gecko
  // holds itself so the compositor can release the slots; never fall back
  // to CPU frames for it, which would reload the page.
  if ((now - mAllHeldSince).ToMilliseconds() < 1000 ||
      (!mLastStallRecovery.IsNull() &&
       (now - mLastStallRecovery).ToMilliseconds() < 2000)) {
    return;
  }
  if (!mStats.mStallRecoveries) {
    VIEW_LOG("view %u: all %u dmabuf slots held for %.0f ms; dropping "
             "Gecko's references to them",
             mId, held, (now - mAllHeldSince).ToMilliseconds());
  }
  ++mStats.mStallRecoveries;
  mLastStallRecovery = now;
  mWithheldForTesting.Clear();
  if (auto* video = HTMLVideoElement::FromNodeOrNull(mVideo)) {
    if (mozilla::VideoFrameContainer* c = video->GetVideoFrameContainer()) {
      c->ClearImagesInHost(mozilla::layers::ClearImagesType::All);
    }
  }
}

void CefView::RestartWithoutSharedFrames() {
  if (!Alive() || !mWantsShared) {
    return;
  }
  CancelContextMenu();
  CancelTimers();
  EndMedia();
  Send(cefhost::CloseView(mId));
  // The old browser's slots die with it; nothing to ack.
  mRetiredDmabufs.Clear();
  for (uint32_t layer = 0; layer < cefhost::kLayerCount; ++layer) {
    mShownDmabuf[layer].reset();
    mLastImage[layer] = nullptr;
  }
  mWantsShared = false;
  mCreated = false;
  mAccessibilityFailed = false;
  UpdateAccessibility();
  mId = mBackend->RekeyView(this);
  nsCString url = mURL.IsEmpty() ? mRequestedURL : mURL;
  mBackend->SendCreateView(this, url, false, mFrameRate);
  SendActive();
  VIEW_LOG("view %u: restarted on the shm path at %s", mId, url.get());
}

void CefView::Send(cefhost::OutMessage&& aMsg) {
  if (Alive()) {
    mBackend->Send(std::move(aMsg));
  }
}

#define ENSURE_ALIVE() NS_ENSURE_TRUE(Alive(), NS_ERROR_NOT_AVAILABLE)

// Navigation
// ----------

NS_IMETHODIMP
CefView::LoadURI(const nsACString& aURI) {
  ENSURE_ALIVE();
  mRequestedURL = aURI;
  if (!mInitialURL.IsEmpty() && mInitialURL.Equals(aURI)) {
    // <zen-engine-browser> passes initialURL to createView and then calls
    // loadURI with it; CreateView already started that load.
    mInitialURL.Truncate();
    return NS_OK;
  }
  mInitialURL.Truncate();
  Send(cefhost::LoadURI(mId, aURI));
  return NS_OK;
}

NS_IMETHODIMP
CefView::GoBack() {
  ENSURE_ALIVE();
  if (mCanGoBack) {
    Send(cefhost::GoBack(mId));
  }
  return NS_OK;
}

NS_IMETHODIMP
CefView::GoForward() {
  ENSURE_ALIVE();
  if (mCanGoForward) {
    Send(cefhost::GoForward(mId));
  }
  return NS_OK;
}

NS_IMETHODIMP
CefView::Reload(bool aBypassCache) {
  ENSURE_ALIVE();
  Send(cefhost::Reload(mId, aBypassCache));
  return NS_OK;
}

NS_IMETHODIMP
CefView::Stop() {
  ENSURE_ALIVE();
  Send(cefhost::Stop(mId));
  return NS_OK;
}

NS_IMETHODIMP
CefView::GetCanGoBack(bool* aCanGoBack) {
  *aCanGoBack = mCanGoBack;
  return NS_OK;
}

NS_IMETHODIMP
CefView::GetCanGoForward(bool* aCanGoForward) {
  *aCanGoForward = mCanGoForward;
  return NS_OK;
}

NS_IMETHODIMP
CefView::GetHistoryEntries(
    nsTArray<RefPtr<nsIZenEngineHistoryEntry>>& aEntries) {
  aEntries.Clear();
  for (const auto& entry : mEntries) {
    aEntries.AppendElement(entry);
  }
  return NS_OK;
}

NS_IMETHODIMP
CefView::GetHistoryIndex(int32_t* aIndex) {
  *aIndex = mIndex;
  return NS_OK;
}

NS_IMETHODIMP
CefView::GetCurrentURL(nsACString& aURL) {
  aURL = mURL;
  return NS_OK;
}

NS_IMETHODIMP
CefView::GetTitle(nsAString& aTitle) {
  aTitle = mTitle;
  return NS_OK;
}

// State and rendering
// -------------------

NS_IMETHODIMP
CefView::SetSize(double aWidth, double aHeight, double aDpr) {
  ENSURE_ALIVE();
  if (!(aWidth > 0) || !(aHeight > 0) || !(aDpr > 0)) {
    return NS_ERROR_INVALID_ARG;
  }
  if (aWidth == mWidth && aHeight == mHeight && aDpr == mDpr) {
    return NS_OK;
  }
  mWidth = aWidth;
  mHeight = aHeight;
  mDpr = aDpr;
  Send(cefhost::SetSize(mId, aWidth, aHeight, aDpr));
  if (mAccessibility) {
    mAccessibility->ScheduleUpdate();
  }
  return NS_OK;
}

NS_IMETHODIMP
CefView::SetActive(bool aActive) {
  ENSURE_ALIVE();
  if (aActive != mActive) {
    mActive = aActive;
    Send(cefhost::SetActive(mId, aActive));
    if (!aActive) {
      mBackend->ViewHidden(this);
    }
    ArmFirstFrameTimer();
    UpdateVsync();
    if (mAccessibility) {
      mAccessibility->ScheduleUpdate();
    }
  }
  return NS_OK;
}

NS_IMETHODIMP
CefView::SetZoom(double aLevel) {
  ENSURE_ALIVE();
  NS_ENSURE_TRUE(aLevel > 0, NS_ERROR_INVALID_ARG);
  Send(cefhost::SetZoom(mId, aLevel));
  return NS_OK;
}

NS_IMETHODIMP
CefView::SetMuted(bool aMuted) {
  ENSURE_ALIVE();
  Send(cefhost::SetMuted(mId, aMuted));
  return NS_OK;
}

NS_IMETHODIMP
CefView::SetFocus(bool aFocused) {
  ENSURE_ALIVE();
  Send(cefhost::SetFocus(mId, aFocused));
  if (aFocused && mAccessibility) {
    RefPtr<CefAccessibility> accessibility = mAccessibility;
    accessibility->RestoreFocus();
  }
  return NS_OK;
}

// Input
// -----

NS_IMETHODIMP
CefView::SendMouse(const nsACString& aType, double aX, double aY,
                   int32_t aButton, uint32_t aModifiers, int32_t aClickCount) {
  ENSURE_ALIVE();
  auto msg = cefhost::Mouse(mId, aType, aX, aY, aButton, aModifiers,
                            aClickCount);
  NS_ENSURE_TRUE(msg, NS_ERROR_INVALID_ARG);
  if (!aType.EqualsLiteral("mousemove")) {
    NoteInput();
  }
  if (aType.EqualsLiteral("mousedown")) {
    // A press in the page means the menu is gone. Its own answer can still
    // be a tick away, and CEF ignores clicks while a menu is pending.
    CancelContextMenu();
  }
  Send(std::move(*msg));
  return NS_OK;
}

NS_IMETHODIMP
CefView::SendWheel(double aX, double aY, double aDeltaX, double aDeltaY,
                   uint32_t aDeltaMode, uint32_t aModifiers) {
  ENSURE_ALIVE();
  NoteInput();
  Send(cefhost::Wheel(mId, aX, aY, aDeltaX, aDeltaY, aDeltaMode, aModifiers));
  return NS_OK;
}

NS_IMETHODIMP
CefView::SendKey(const nsACString& aType, const nsAString& aKey,
                 const nsAString& aCode, uint32_t aKeyCode,
                 const nsAString& aText, uint32_t aModifiers, bool aRepeat) {
  ENSURE_ALIVE();
  auto msg = cefhost::Key(mId, aType, aKey, aCode, aKeyCode, aText,
                          aModifiers, aRepeat);
  NS_ENSURE_TRUE(msg, NS_ERROR_INVALID_ARG);
  if (aType.EqualsLiteral("keydown")) {
    NoteInput();
    CancelContextMenu();  // as for mousedown
  }
  Send(std::move(*msg));
  return NS_OK;
}

NS_IMETHODIMP
CefView::GetIme(nsIZenEngineIME** aIme) {
  nsCOMPtr<nsIZenEngineIME> ime = this;
  ime.forget(aIme);
  return NS_OK;
}

NS_IMETHODIMP
CefView::SetComposition(const nsAString& aText, int32_t aCursor) {
  ENSURE_ALIVE();
  Send(cefhost::ImeSetComposition(mId, aText, aCursor));
  return NS_OK;
}

NS_IMETHODIMP
CefView::Commit(const nsAString& aText) {
  ENSURE_ALIVE();
  Send(cefhost::ImeCommit(mId, aText));
  return NS_OK;
}

NS_IMETHODIMP
CefView::Cancel() {
  ENSURE_ALIVE();
  Send(cefhost::ImeCancel(mId));
  return NS_OK;
}

// Accessibility
// -------------

Element* CefView::Placeholder() const {
  Element* canvas = mCanvas[cefhost::kLayerMain];
  return canvas ? canvas->GetParentElement() : nullptr;
}

void CefView::UpdateAccessibility() {
  const bool want = Alive() && mCreated && !mAccessibilityFailed &&
                    CefAccessibility::IsWanted() &&
                    mBackend->MayHaveCapability(cefhost::kCapAccessibility);
  if (want == !!mAccessibility) {
    return;
  }
  VIEW_LOG("view %u: accessibility %s", mId, want ? "on" : "off");
  if (want) {
    mAccessibility = new CefAccessibility(this);
    Send(cefhost::A11yEnable(mId, true));
    return;
  }
  if (mCreated) {
    Send(cefhost::A11yEnable(mId, false));
  }
  RefPtr<CefAccessibility> accessibility = mAccessibility.forget();
  accessibility->Shutdown();
}

void CefView::AccessibilityFailed() {
  VIEW_LOG("view %u: bad accessibility data", mId);
  mAccessibilityFailed = true;
  UpdateAccessibility();
}

void CefView::SendCaretBrowsing(bool aEnabled) {
  if (mCreated && mBackend->MayHaveCapability(cefhost::kCapAccessibility)) {
    Send(cefhost::CaretBrowsing(mId, aEnabled));
  }
}

// Lifetime
// --------

NS_IMETHODIMP
CefView::Close() {
  if (mClosed) {
    return NS_OK;
  }
  CancelContextMenu();
  CancelTimers();
  EndMedia();
  Send(cefhost::CloseView(mId));
  mClosed = true;
  CefAccessibility::Unwatch(this);
  UpdateAccessibility();
  mRetiredDmabufs.Clear();
  mWithheldForTesting.Clear();
  for (auto& shown : mShownDmabuf) {
    shown.reset();
  }
  for (auto& image : mLastImage) {
    image = nullptr;
  }
  mDelegate = nullptr;
  // The host closes the DevTools with the page (VIEW_CLOSED for them).
  mDevTools = nullptr;
  DetachSurface();
  for (auto& frame : mLastFrame) {
    frame = nullptr;
  }
  mBackend->ViewClosed(this);
  return NS_OK;
}

NS_IMETHODIMP
CefView::GetDelegate(nsIZenEngineViewDelegate** aDelegate) {
  nsCOMPtr<nsIZenEngineViewDelegate> d = mDelegate;
  d.forget(aDelegate);
  return NS_OK;
}

NS_IMETHODIMP
CefView::SetDelegate(nsIZenEngineViewDelegate* aDelegate) {
  NS_ENSURE_TRUE(!mClosed || !aDelegate, NS_ERROR_NOT_AVAILABLE);
  mDelegate = aDelegate;
  return NS_OK;
}

// nsIZenEngineSurface
// -------------------

NS_IMETHODIMP
CefView::AttachSurface(Element* aMain, Element* aPopup, Element* aVideo) {
  NS_ENSURE_TRUE(!mClosed, NS_ERROR_NOT_AVAILABLE);
  NS_ENSURE_TRUE(HTMLCanvasElement::FromNodeOrNull(aMain),
                 NS_ERROR_INVALID_ARG);
  NS_ENSURE_TRUE(!aPopup || HTMLCanvasElement::FromNodeOrNull(aPopup),
                 NS_ERROR_INVALID_ARG);
  NS_ENSURE_TRUE(!aVideo || HTMLVideoElement::FromNodeOrNull(aVideo),
                 NS_ERROR_INVALID_ARG);
  SetVideoShown(false);
  mCanvas[cefhost::kLayerMain] = aMain;
  mCanvas[cefhost::kLayerPopup] = aPopup;
  mVideo = aVideo;
  UpdatePopupCanvas();
  for (uint32_t layer = 0; layer < cefhost::kLayerCount; ++layer) {
    Draw(layer);
  }
  if (mAccessibility) {
    mAccessibility->PlaceholderChanged();
  }
  return NS_OK;
}

NS_IMETHODIMP
CefView::DetachSurface() {
  SetVideoShown(false);
  mCanvas[cefhost::kLayerMain] = nullptr;
  mCanvas[cefhost::kLayerPopup] = nullptr;
  mVideo = nullptr;
  if (mAccessibility) {
    mAccessibility->PlaceholderChanged();
  }
  return NS_OK;
}

NS_IMETHODIMP
CefView::CopyFrame(Element* aCanvas, bool* aDrawn) {
  *aDrawn = false;
  auto* canvas = HTMLCanvasElement::FromNodeOrNull(aCanvas);
  NS_ENSURE_TRUE(canvas && canvas->GetCurrentContextType() ==
                               CanvasContextType::ImageBitmap,
                 NS_ERROR_INVALID_ARG);
  RefPtr<mozilla::gfx::SourceSurface> frame = mLastFrame[cefhost::kLayerMain];
  if (!frame && mLastImage[cefhost::kLayerMain]) {
    frame = mLastImage[cefhost::kLayerMain]->GetAsSourceSurface();
  }
  mozilla::gfx::IntSize size(int32_t(canvas->Width()),
                             int32_t(canvas->Height()));
  if (!frame || frame->GetSize().IsEmpty() || size.IsEmpty()) {
    return NS_OK;
  }
  // A small copy, so that the frame's own buffer goes back to the engine.
  RefPtr<mozilla::gfx::DrawTarget> target =
      mozilla::gfx::Factory::CreateDrawTarget(
          mozilla::gfx::BackendType::SKIA, size,
          mozilla::gfx::SurfaceFormat::B8G8R8A8);
  NS_ENSURE_TRUE(target, NS_ERROR_OUT_OF_MEMORY);
  float scale = float(size.width) / float(frame->GetSize().width);
  target->DrawSurface(
      frame,
      mozilla::gfx::Rect(0, 0, float(size.width),
                         float(frame->GetSize().height) * scale),
      mozilla::gfx::Rect(mozilla::gfx::IntRect({}, frame->GetSize())));
  RefPtr<mozilla::gfx::SourceSurface> copy = target->Snapshot();
  ErrorResult rv;
  RefPtr<ImageBitmap> bitmap = ImageBitmap::CreateFromSourceSurface(
      canvas->OwnerDoc()->GetScopeObject(), copy, rv);
  if (!rv.Failed() && bitmap) {
    static_cast<ImageBitmapRenderingContext*>(canvas->GetCurrentContext())
        ->TransferFromImageBitmap(bitmap, rv);
    *aDrawn = !rv.Failed();
  }
  rv.SuppressException();
  return NS_OK;
}

NS_IMETHODIMP
CefView::GetFrameCount(uint32_t* aCount) {
  *aCount = mFrameCount;
  return NS_OK;
}

NS_IMETHODIMP
CefView::GetFrameStats(JSContext* aCx, JS::MutableHandle<JS::Value> aOut) {
  JS::Rooted<JSObject*> obj(aCx, JS_NewPlainObject(aCx));
  JS::Rooted<JSObject*> latency(
      aCx, JS::NewArrayObject(aCx, mStats.mLatency.Length()));
  NS_ENSURE_TRUE(obj && latency, NS_ERROR_OUT_OF_MEMORY);
  JS::Rooted<JS::Value> v(aCx);
  for (uint32_t i = 0; i < mStats.mLatency.Length(); ++i) {
    v.setNumber(mStats.mLatency[i]);
    NS_ENSURE_TRUE(JS_DefineElement(aCx, latency, i, v, JSPROP_ENUMERATE),
                   NS_ERROR_FAILURE);
  }
  auto stat = [&](const char* aName, const Stat& aStat) {
    JS::Rooted<JSObject*> s(aCx, JS_NewPlainObject(aCx));
    return s &&
           DefineValue(aCx, s, "avg",
                       JS::NumberValue(aStat.mCount
                                           ? aStat.mSum / aStat.mCount
                                           : 0)) &&
           DefineValue(aCx, s, "max", JS::NumberValue(aStat.mMax)) &&
           DefineValue(aCx, obj, aName, JS::ObjectValue(*s));
  };
  bool ok = DefineValue(aCx, obj, "frames", JS::NumberValue(mStats.mFrames)) &&
            DefineValue(aCx, obj, "vsyncFrames",
                        JS::BooleanValue(mExternalBeginFrame)) &&
            DefineValue(aCx, obj, "dmabufFrames",
                        JS::NumberValue(mStats.mDmabufFrames)) &&
            DefineValue(aCx, obj, "forcedAcks",
                        JS::NumberValue(mStats.mForcedAcks)) &&
            DefineValue(aCx, obj, "maxSlotsHeld",
                        JS::NumberValue(mStats.mMaxHeld)) &&
            DefineValue(aCx, obj, "stallRecoveries",
                        JS::NumberValue(mStats.mStallRecoveries)) &&
            stat("releaseMs", mStats.mRelease) &&
            DefineValue(aCx, obj, "sharedFrames", JS::BooleanValue(mWantsShared)) &&
            DefineValue(aCx, obj, "accessibilityUpdates",
                        JS::NumberValue(mAccessibilityUpdates)) &&
            DefineValue(aCx, obj, "superseded",
                        JS::NumberValue(mStats.mSuperseded)) &&
            stat("copyMs", mStats.mCopy) && stat("deliverMs", mStats.mDeliver) &&
            stat("presentMs", mStats.mPresent) &&
            DefineValue(aCx, obj, "latencyMs", JS::ObjectValue(*latency));
  NS_ENSURE_TRUE(ok, NS_ERROR_FAILURE);
  aOut.setObject(*obj);
  return NS_OK;
}

NS_IMETHODIMP
CefView::WithholdFrameReleasesForTesting(bool aWithhold) {
  mWithholdForTesting = aWithhold;
  if (!aWithhold) {
    mWithheldForTesting.Clear();
  }
  return NS_OK;
}

NS_IMETHODIMP
CefView::ResetFrameStats() {
  mStats = FrameStats();
  mInputSent = mozilla::TimeStamp();
  return NS_OK;
}

NS_IMETHODIMP
CefView::GetCrashed(bool* aCrashed) {
  *aCrashed = mDead;
  return NS_OK;
}

NS_IMETHODIMP
CefView::ContextMenuCommand(uint32_t aRequestId, const nsACString& aCommand,
                            const nsACString& aArg) {
  auto msg = cefhost::ContextMenuCommand(mId, aRequestId, aCommand, aArg);
  NS_ENSURE_TRUE(msg, NS_ERROR_INVALID_ARG);
  if (mMenuRequest != mozilla::Some(aRequestId)) {
    VIEW_LOG("view %u: late context menu answer %u (%s)", mId, aRequestId,
             PromiseFlatCString(aCommand).get());
    return NS_OK;  // already answered, dropped, or replaced by a newer menu
  }
  VIEW_LOG("view %u: context menu %u -> %s", mId, aRequestId,
           PromiseFlatCString(aCommand).get());
  mMenuRequest.reset();
  if (Alive()) {
    Send(std::move(*msg));
  }
  return NS_OK;
}

NS_IMETHODIMP
CefView::ShowDevTools(double aInspectX, double aInspectY, double aWidth,
                      double aHeight, double aDpr, nsIZenEngineView** aView) {
  ENSURE_ALIVE();
  NS_ENSURE_TRUE(mBackend->MayHaveCapability(cefhost::kCapDevTools),
                 NS_ERROR_NOT_IMPLEMENTED);
  if (!(aDpr > 0)) {
    aDpr = mDpr;
  }
  if (RefPtr<CefView> open = LiveDevTools()) {
    // Focuses them and inspects the point; id and size are ignored.
    Send(cefhost::ShowDevTools(mId, open->Id(), aWidth, aHeight, aDpr,
                               aInspectX, aInspectY));
    open.forget(aView);
    return NS_OK;
  }
  RefPtr<CefView> devtools = mBackend->CreateDevToolsView(mContext);
  VIEW_LOG("view %u: DevTools as view %u", mId, devtools->Id());
  // ShowDevTools first: the host knows the new id only after it.
  Send(cefhost::ShowDevTools(mId, devtools->Id(), aWidth, aHeight, aDpr,
                             aInspectX, aInspectY));
  // CPU frames: DevTools has no <video> to show dmabufs in, and
  // RestartWithoutSharedFrames can't recreate a DevTools view.
  devtools->InitState(aWidth, aHeight, aDpr, true, false, mFrameRate);
  mDevTools = devtools;
  devtools.forget(aView);
  return NS_OK;
}

NS_IMETHODIMP
CefView::CloseDevTools() {
  if (LiveDevTools()) {
    Send(cefhost::CloseDevTools(mId));  // VIEW_CLOSED for them follows
  }
  return NS_OK;
}

NS_IMETHODIMP
CefView::GetDevTools(nsIZenEngineView** aView) {
  RefPtr<CefView> open = LiveDevTools();
  open.forget(aView);
  return NS_OK;
}

NS_IMETHODIMP
CefView::GetDevToolsSupported(bool* aSupported) {
  *aSupported = mBackend && mBackend->MayHaveCapability(cefhost::kCapDevTools);
  return NS_OK;
}

// nsIZenEngineUIChannel

NS_IMETHODIMP
CefView::GetUiSupported(bool* aSupported) {
  *aSupported = mBackend && mBackend->MayHaveCapability(cefhost::kCapUI);
  return NS_OK;
}

NS_IMETHODIMP
CefView::SendUIMessage(const nsACString& aJSON) {
  ENSURE_ALIVE();
  NS_ENSURE_TRUE(mBackend->MayHaveCapability(cefhost::kCapUI),
                 NS_ERROR_NOT_AVAILABLE);
  NS_ENSURE_TRUE(aJSON.Length() <= cefhost::kMaxUIText, NS_ERROR_INVALID_ARG);
  for (auto& msg : cefhost::UICommand(mId, aJSON)) {
    Send(std::move(msg));
  }
  return NS_OK;
}

void CefView::HandleUIEvent(const cefhost::InMessage& aMsg) {
  if (mUIText.Length() + aMsg.mUIText.Length() > cefhost::kMaxUIText) {
    mUIText.Truncate();
    return;
  }
  mUIText.Append(aMsg.mUIText);
  if (aMsg.mFlag) {
    return;
  }
  nsCString json = std::move(mUIText);
  mUIText.Truncate();
  if (nsCOMPtr<nsIZenEngineUIDelegate> ui = do_QueryInterface(mDelegate)) {
    ui->OnUIMessage(json);
  } else {
    SendUIMessage("{\"type\":\"refuseAll\"}"_ns);
  }
}

NS_IMETHODIMP
CefView::SendAutofillCommand(const nsACString& aFrameId,
                             const nsACString& aDocumentId,
                             const nsACString& aOrigin,
                             const nsACString& aJson) {
  ENSURE_ALIVE();
  // Never before the host said it knows this message: aJson may hold a
  // password.
  NS_ENSURE_TRUE(mBackend->HasCapability(cefhost::kCapAutofill),
                 NS_ERROR_NOT_AVAILABLE);
  auto msg =
      cefhost::AutofillCommand(mId, aFrameId, aDocumentId, aOrigin, aJson);
  NS_ENSURE_TRUE(msg, NS_ERROR_INVALID_ARG);
  Send(std::move(*msg));
  return NS_OK;
}

void CefView::CancelContextMenu() {
  if (mMenuRequest && Alive()) {
    VIEW_LOG("view %u: context menu %u -> cancel", mId, *mMenuRequest);
    Send(*cefhost::ContextMenuCommand(mId, *mMenuRequest, "cancel"_ns,
                                      ""_ns));
  }
  mMenuRequest.reset();
}

bool CefView::ShowInVideo(mozilla::layers::Image* aImage) {
  auto* video = HTMLVideoElement::FromNodeOrNull(mVideo);
  if (!video) {
    return false;
  }
  mozilla::VideoFrameContainer* container = video->GetVideoFrameContainer();
  if (!container) {
    return false;
  }
  // As a decoder would: the async container hands the frame to the
  // compositor through ImageBridge, and later frames repaint without the
  // main thread.
  container->SetCurrentFrame(aImage->GetSize(), aImage,
                             mozilla::TimeStamp::Now(),
                             mozilla::media::TimeUnit::Zero(),
                             mozilla::media::TimeUnit::Zero());
  container->Invalidate();
  if (mVideoSize != mozilla::Some(aImage->GetSize())) {
    // The container notes a new size in a task of its own, too late for the
    // call above. Without another one after it, the video keeps its old size
    // until the next frame: a page that paints only once would stay blank.
    mVideoSize = mozilla::Some(aImage->GetSize());
    mozilla::AbstractThread::MainThread()->Dispatch(NS_NewRunnableFunction(
        "CefView::VideoSizeChanged",
        [container = RefPtr{container}] { container->Invalidate(); }));
  }
  SetVideoShown(true);
  return true;
}

void CefView::SetVideoShown(bool aShown) {
  if (!aShown) {
    mVideoSize.reset();
  }
  if (aShown == mVideoShown || !mVideo) {
    mVideoShown = aShown && mVideo;
    return;
  }
  mVideoShown = aShown;
  if (Element* parent = mVideo->GetParentElement()) {
    RefPtr<nsAtom> attr = NS_Atomize(u"gpu-frames"_ns);
    mozilla::IgnoredErrorResult rv;
    if (aShown) {
      parent->SetAttr(attr, u""_ns, rv);
    } else {
      parent->UnsetAttr(attr, rv);
    }
  }
  if (!aShown) {
    if (auto* video = HTMLVideoElement::FromNode(mVideo)) {
      if (mozilla::VideoFrameContainer* c = video->GetVideoFrameContainer()) {
        // Let go of the last dmabuf so its slot can be acked.
        c->ClearImagesInHost(mozilla::layers::ClearImagesType::All);
        if (auto* images = c->GetImageContainer()) {
          images->SetCurrentImages({});
        }
      }
    }
  }
}

bool CefView::Draw(uint32_t aLayer) {
  if (aLayer == cefhost::kLayerMain && mLastImage[aLayer] &&
      ShowInVideo(mLastImage[aLayer])) {
    return true;
  }
  if (aLayer == cefhost::kLayerMain && !mLastImage[aLayer]) {
    SetVideoShown(false);
  }
  auto* canvas = HTMLCanvasElement::FromNodeOrNull(mCanvas[aLayer]);
  RefPtr<mozilla::gfx::SourceSurface> surface = mLastFrame[aLayer];
  RefPtr<mozilla::layers::Image> image = mLastImage[aLayer];
  if (!canvas || (!surface && !image) ||
      canvas->GetCurrentContextType() != CanvasContextType::ImageBitmap) {
    return false;
  }
  auto* context =
      static_cast<ImageBitmapRenderingContext*>(canvas->GetCurrentContext());
  nsIGlobalObject* global = canvas->OwnerDoc()->GetScopeObject();
  if (!context || !global) {
    return false;
  }
  ErrorResult rv;
  if (image) {
    // The compositor samples the dmabuf itself (patched bitmaprenderer).
    context->SetImageForZen(image, rv);
    if (rv.Failed()) {
      rv.SuppressException();
      return false;
    }
    return true;
  }
  RefPtr<ImageBitmap> bitmap =
      ImageBitmap::CreateFromSourceSurface(global, surface, rv);
  if (rv.Failed() || !bitmap) {
    rv.SuppressException();
    return false;
  }
  // Takes the image without copying; the canvas shows it from the next
  // paint, through WebRender's shared surfaces.
  context->TransferFromImageBitmap(bitmap, rv);
  if (rv.Failed()) {
    rv.SuppressException();
    return false;
  }
  return true;
}

void CefView::PresentFrame(uint32_t aLayer, CefFrame&& aFrame) {
  if (mClosed || aLayer >= cefhost::kLayerCount) {
    return;
  }
  if (aLayer == cefhost::kLayerArtwork) {
    if (mMedia && aFrame.mSurface) {
      mMedia->SetArtwork(aFrame.mSurface);
    }
    return;
  }
  mozilla::TimeStamp start = mozilla::TimeStamp::Now();
  RetireDmabuf(aLayer);
  if (aFrame.mDmabuf) {
    RefPtr<mozilla::layers::Image> image = aFrame.mDmabuf->ImageFor(
        uint32_t(aFrame.mDmabufSlot), std::move(aFrame.mFence));
    if (!image) {
      Send(cefhost::FrameAck(mId, aLayer, aFrame.mDmabuf->Generation(),
                             uint32_t(aFrame.mDmabufSlot)));
      AckReleasedDmabufs();
      mBackend->SharedFramesFailed(this, "can't import the buffers");
      return;
    }
    if (mWithholdForTesting) {
      mWithheldForTesting.AppendElement(image);
    }
    mShownDmabuf[aLayer] =
        mozilla::Some(DmabufSlot{aFrame.mDmabuf,
                                 uint32_t(aFrame.mDmabufSlot), aLayer});
    mLastImage[aLayer] = std::move(image);
    mLastFrame[aLayer] = nullptr;
    if (aLayer == cefhost::kLayerMain) {
      ++mStats.mDmabufFrames;
    }
  } else {
    // CPU frames of the page go through the video's async ImageContainer
    // too: a canvas update repaints the whole browser window on the main
    // thread each frame (about 2x the main-thread CPU on a laptop, and fewer
    // frames at 144 Hz). DHYANA_CEF_SHM_IN_CANVAS=1 goes back to the canvas.
    static const bool sShmInCanvas = !!getenv("DHYANA_CEF_SHM_IN_CANVAS");
    if (!sShmInCanvas && aLayer == cefhost::kLayerMain && mVideo) {
      RefPtr<mozilla::gfx::SourceSurface> surface = aFrame.mSurface;
      mLastImage[aLayer] =
          new mozilla::layers::SourceSurfaceImage(surface->GetSize(), surface);
    } else {
      mLastImage[aLayer] = nullptr;
    }
    mLastFrame[aLayer] = std::move(aFrame.mSurface);
  }
  bool drawn = Draw(aLayer);
  AckReleasedDmabufs();
  mozilla::TimeStamp end = mozilla::TimeStamp::Now();
  double presentMs = (end - start).ToMilliseconds();
  VIEW_LOG("view %u: presented layer %u in %.2f ms", mId, aLayer, presentMs);
  if (aLayer != cefhost::kLayerMain) {
    return;
  }
  ++mFrameCount;
  if (mFirstFrameTimer) {
    mFirstFrameTimer->Cancel();
  }
  ++mStats.mFrames;
  mStats.mSuperseded += aFrame.mSuperseded;
  mStats.mCopy.Add(aFrame.mCopyMs);
  if (!aFrame.mReceived.IsNull()) {
    mStats.mDeliver.Add((start - aFrame.mReceived).ToMilliseconds());
  }
  mStats.mPresent.Add(presentMs);
  if (!mInputSent.IsNull()) {
    if (mStats.mLatency.Length() < 10000) {
      mStats.mLatency.AppendElement((end - mInputSent).ToMilliseconds());
    }
    mInputSent = mozilla::TimeStamp();
  }
  if (!mFirstPaint && drawn) {
    mFirstPaint = true;
    if (nsCOMPtr<nsIZenEngineViewDelegate> d = mDelegate) {
      d->OnFirstPaint();
    }
  }
}

void CefView::UpdatePopupCanvas() {
  RefPtr<Element> popup = mCanvas[cefhost::kLayerPopup];
  if (!popup) {
    return;
  }
  if (!mPopupShown || mPopupW <= 0 || mPopupH <= 0) {
    mozilla::IgnoredErrorResult rv;
    popup->SetAttr(nsGkAtoms::hidden, u""_ns, rv);
    return;
  }
  NS_ConvertUTF8toUTF16 style(nsPrintfCString(
      "position:absolute;pointer-events:none;left:%gpx;top:%gpx;"
      "width:%gpx;height:%gpx;",
      mPopupX, mPopupY, mPopupW, mPopupH));
  mozilla::IgnoredErrorResult rv;
  popup->SetAttr(nsGkAtoms::style, style, rv);
  popup->UnsetAttr(nsGkAtoms::hidden, rv);
}

// Host messages
// -------------

void CefView::HandleMessage(cefhost::InMessage& aMsg) {
  if (!Alive()) {
    return;
  }
  // Kept alive across the callbacks, which may close the view.
  RefPtr<CefView> kungFuDeathGrip = this;
  nsCOMPtr<nsIZenEngineViewDelegate> d = mDelegate;
  switch (aMsg.mKind) {
    case Kind::URLChanged:
      mURL = aMsg.mURL;
      mInitialURL.Truncate();
      if (d) {
        d->OnURLChanged(mURL, aMsg.mIsSameDocument);
      }
      break;
    case Kind::TitleChanged:
      mTitle = aMsg.mText;
      if (mIndex >= 0 && uint32_t(mIndex) < mEntries.Length()) {
        mEntries[mIndex]->SetTitle(mTitle);
      }
      if (d) {
        d->OnTitleChanged(mTitle);
      }
      break;
    case Kind::FaviconChanged:
      if (d) {
        d->OnFaviconChanged(aMsg.mURLs);
      }
      break;
    case Kind::LoadingState:
      mCanGoBack = aMsg.mCanGoBack;
      mCanGoForward = aMsg.mCanGoForward;
      if (d) {
        d->OnLoadingStateChanged(aMsg.mLoading, mCanGoBack, mCanGoForward);
      }
      break;
    case Kind::LoadProgress:
      if (d) {
        d->OnLoadProgress(aMsg.mProgress);
      }
      break;
    case Kind::LoadError:
      if (d) {
        d->OnLoadError(aMsg.mCode, aMsg.mURL, aMsg.mText);
      }
      break;
    case Kind::History: {
      // A window around the current entry when the list is long; the
      // indices here are then relative to that window.
      mEntries.Clear();
      for (auto& item : aMsg.mHistory) {
        mEntries.AppendElement(
            new nsZenEngineHistoryEntry(item.mURL, item.mTitle));
      }
      int32_t index = aMsg.mHistoryIndex - int32_t(aMsg.mHistoryFirst);
      mIndex = index >= 0 && uint32_t(index) < mEntries.Length() ? index : -1;
      if (mIndex >= 0 && aMsg.mHistoryIndex >= 0) {
        mCanGoBack = aMsg.mHistoryIndex > 0;
        mCanGoForward = uint32_t(aMsg.mHistoryIndex) + 1 < aMsg.mHistoryTotal;
      }
      break;
    }
    case Kind::Cursor:
      if (d) {
        d->OnCursorChanged(aMsg.mURL);
      }
      break;
    case Kind::Status:
      if (d) {
        nsString text = aMsg.mText;
        if (text.IsEmpty()) {
          text.SetIsVoid(true);
        }
        d->OnStatusMessage(text);
      }
      break;
    case Kind::Audio:
      if (d) {
        d->OnAudioStateChanged(aMsg.mFlag);
      }
      break;
    case Kind::NewWindowRequest:
      HandleNewWindowRequest(aMsg);
      break;
    case Kind::ViewCreated:
      mCreated = true;
      ArmFirstFrameTimer();
      UpdateAccessibility();
      if (CefAccessibility::CaretBrowsing()) {
        SendCaretBrowsing(true);
      }
      break;
    case Kind::A11yUpdate:
      ++mAccessibilityUpdates;
      if (RefPtr<CefAccessibility> accessibility = mAccessibility) {
        accessibility->HandleUpdate(aMsg);
      }
      break;
    case Kind::ContextMenu:
      HandleContextMenu(aMsg);
      break;
    case Kind::DeviceChooser:
      HandleDeviceChooser(aMsg);
      break;
    case Kind::ContextMenuClosed:
      VIEW_LOG("view %u: host closed context menu %u", mId, aMsg.mRequestId);
      if (mMenuRequest == mozilla::Some(aMsg.mRequestId)) {
        mMenuRequest.reset();
        if (nsCOMPtr<nsIZenEngineContextMenuDelegate> menu =
                do_QueryInterface(d)) {
          menu->OnContextMenuClosed(aMsg.mRequestId);
        }
      }
      break;
    case Kind::UIEvent:
      HandleUIEvent(aMsg);
      break;
    case Kind::EmeBlocked:
      if (nsCOMPtr<nsIZenEngineMediaDelegate> media = do_QueryInterface(d)) {
        media->OnEmeBlocked(aMsg.mKeySystem, aMsg.mFlag, aMsg.mFrameURL);
      }
      break;
    case Kind::MediaSession:
      HandleMediaSession(aMsg.mMedia);
      break;
    case Kind::PipState:
      mInPictureInPicture = aMsg.mFlag;
      if (!aMsg.mFlag) {
        mLastFrame[cefhost::kLayerPip] = nullptr;
        mCanvas[cefhost::kLayerPip] = nullptr;
      }
      if (mMedia) {
        mMedia->SetPictureInPicture(aMsg.mFlag);
      }
      if (nsCOMPtr<nsIZenEngineMediaDelegate> media = do_QueryInterface(d)) {
        media->OnPictureInPictureChange(aMsg.mFlag, aMsg.mPlaying, aMsg.mWidth,
                                        aMsg.mHeight);
      }
      break;
    case Kind::AutofillEvent:
      if (nsCOMPtr<nsIZenEngineAutofillDelegate> autofill =
              do_QueryInterface(d)) {
        (void)autofill->OnAutofillEvent(
            aMsg.mAutofillKind, aMsg.mFrameId, aMsg.mDocumentId, aMsg.mOrigin,
            aMsg.mAncestorOrigins, aMsg.mX, aMsg.mY, aMsg.mRectWidth,
            aMsg.mRectHeight, aMsg.mJson);
      }
      break;
    case Kind::RendererGone:
      OnCrashed(aMsg.mReason);
      break;
    case Kind::ViewClosed:
      // The host already dropped the browser; nothing to send back.
      mMenuRequest.reset();
      CancelTimers();
      EndMedia();
      mDead = true;
      UpdateVsync();
      UpdateAccessibility();
      if (nsCOMPtr<nsIZenEngineLifecycleDelegate> life = do_QueryInterface(d)) {
        life->OnCloseRequested();
      }
      break;
    case Kind::PopupShow:
      mPopupShown = true;
      UpdatePopupCanvas();
      break;
    case Kind::PopupRect:
      mPopupX = aMsg.mX;
      mPopupY = aMsg.mY;
      mPopupW = aMsg.mRectWidth;
      mPopupH = aMsg.mRectHeight;
      UpdatePopupCanvas();
      break;
    case Kind::PopupHide:
      mPopupShown = false;
      mLastFrame[cefhost::kLayerPopup] = nullptr;
      mLastImage[cefhost::kLayerPopup] = nullptr;
      RetireDmabuf(cefhost::kLayerPopup);
      AckReleasedDmabufs();
      UpdatePopupCanvas();
      break;
    default:
      // ImeRange: not used yet.
      break;
  }
}

void CefView::HandleNewWindowRequest(const cefhost::InMessage& aMsg) {
  // <zen-engine-browser> opens the URL in a new Blink tab itself and answers
  // "deny", so the host can drop its window right away. (Adopting the
  // host's window to keep window.opener is a later step.)
  Send(cefhost::NewWindowReply(mId, aMsg.mRequestId, false, 0));
  nsCOMPtr<nsIZenEngineViewDelegate> d = mDelegate;
  if (!d) {
    return;
  }
  AutoJSAPI jsapi;
  if (!jsapi.Init(xpc::PrivilegedJunkScope())) {
    return;
  }
  JSContext* cx = jsapi.cx();
  JS::Rooted<JSObject*> req(cx, JS_NewPlainObject(cx));
  if (!req) {
    return;
  }
  JS::Rooted<JS::Value> v(cx);
  NS_ConvertUTF8toUTF16 url(aMsg.mURL);
  NS_ConvertUTF8toUTF16 disposition(aMsg.mDisposition);
  if (!xpc::NonVoidStringToJsval(cx, url, &v) ||
      !JS_DefineProperty(cx, req, "url", v, JSPROP_ENUMERATE) ||
      !xpc::NonVoidStringToJsval(cx, disposition, &v) ||
      !JS_DefineProperty(cx, req, "disposition", v, JSPROP_ENUMERATE) ||
      !(v.setBoolean(aMsg.mUserGesture), true) ||
      !JS_DefineProperty(cx, req, "userGesture", v, JSPROP_ENUMERATE)) {
    return;
  }
  JS::Rooted<JS::Value> reqVal(cx, JS::ObjectValue(*req));
  RefPtr<Promise> result;
  (void)d->OnNewWindowRequest(reqVal, cx, getter_AddRefs(result));
}

void CefView::HandleContextMenu(const cefhost::InMessage& aMsg) {
  // The host already dropped an older one (with ContextMenuClosed).
  VIEW_LOG("view %u: context menu %u at %g,%g", mId, aMsg.mRequestId, aMsg.mX,
           aMsg.mY);
  mMenuRequest = mozilla::Some(aMsg.mRequestId);
  nsCOMPtr<nsIZenEngineContextMenuDelegate> menu =
      do_QueryInterface(mDelegate);
  if (!menu) {
    CancelContextMenu();
    return;
  }
  AutoJSAPI jsapi;
  if (!jsapi.Init(xpc::PrivilegedJunkScope())) {
    CancelContextMenu();
    return;
  }
  JSContext* cx = jsapi.cx();
  JS::Rooted<JSObject*> obj(cx, JS_NewPlainObject(cx));
  JS::Rooted<JSObject*> suggestions(
      cx, JS::NewArrayObject(cx, aMsg.mSuggestions.Length()));
  bool ok = obj && suggestions;
  for (uint32_t i = 0; ok && i < aMsg.mSuggestions.Length(); ++i) {
    JS::Rooted<JS::Value> v(cx);
    ok = xpc::NonVoidStringToJsval(cx, aMsg.mSuggestions[i], &v) &&
         JS_DefineElement(cx, suggestions, i, v, JSPROP_ENUMERATE);
  }
  ok = ok &&
       DefineValue(cx, obj, "requestId", JS::NumberValue(aMsg.mRequestId)) &&
       DefineValue(cx, obj, "x", JS::NumberValue(aMsg.mX)) &&
       DefineValue(cx, obj, "y", JS::NumberValue(aMsg.mY)) &&
       DefineString(cx, obj, "pageURL", aMsg.mURL) &&
       DefineString(cx, obj, "frameURL", aMsg.mFrameURL) &&
       DefineString(cx, obj, "linkURL", aMsg.mLinkURL) &&
       DefineString(cx, obj, "titleText", aMsg.mTitleText) &&
       DefineString(cx, obj, "srcURL", aMsg.mSrcURL) &&
       DefineString(cx, obj, "selectionText", aMsg.mText) &&
       DefineString(cx, obj, "misspelledWord", aMsg.mMisspelledWord) &&
       DefineValue(cx, obj, "suggestions", JS::ObjectValue(*suggestions));
  const struct {
    const char* mName;
    bool mValue;
  } flags[] = {
      {"isLink", aMsg.mIsLink},       {"isMedia", aMsg.mIsMedia},
      {"isImage", aMsg.mIsImage},     {"isVideo", aMsg.mIsVideo},
      {"isSelection", aMsg.mIsSelection},
      {"isEditable", aMsg.mIsEditable}, {"canUndo", aMsg.mCanUndo},
      {"canRedo", aMsg.mCanRedo},     {"canCut", aMsg.mCanCut},
      {"canCopy", aMsg.mCanCopy},     {"canPaste", aMsg.mCanPaste},
      {"canDelete", aMsg.mCanDelete}, {"canSelectAll", aMsg.mCanSelectAll},
      {"linkTruncated", aMsg.mLinkTruncated},
      {"srcTruncated", aMsg.mSrcTruncated},
  };
  for (const auto& f : flags) {
    ok = ok && DefineValue(cx, obj, f.mName, JS::BooleanValue(f.mValue));
  }
  if (!ok) {
    CancelContextMenu();
    return;
  }
  JS::Rooted<JS::Value> val(cx, JS::ObjectValue(*obj));
  if (NS_FAILED(menu->OnContextMenu(val))) {
    CancelContextMenu();
  }
}

// nsIZenEngineMedia
// -----------------

void CefView::HandleMediaSession(const cefhost::MediaState& aState) {
  mSessionHasPip =
      aState.mControllable &&
      (aState.mActions & (1u << uint32_t(cefhost::MediaAction::EnterPip)));
  if (!mMedia || !mMedia->Controller()) {
    if (!aState.mControllable) {
      return;
    }
    // Not a strong reference, which would be a cycle: the view owns mMedia,
    // which drops the callback when it goes.
    mMedia = std::make_unique<CefMedia>(
        std::bind_front(&CefView::OnMediaAction, this));
  }
  bool isPrivate = false;
  mContext->GetIsPrivate(&isPrivate);
  const bool activated = mMedia->Update(
      aState,
      isPrivate &&
          !mozilla::StaticPrefs::media_privatebrowsing_metadata_enabled());
  mMedia->SetPictureInPicture(mInPictureInPicture);
  if (!activated) {
    return;
  }
  nsCOMPtr<nsIZenEngineMediaDelegate> media = do_QueryInterface(mDelegate);
  if (media) {
    media->OnMediaControllerActivated();
  }
}

void CefView::OnMediaAction(const CefMedia::Action& aAction) {
  if (!Alive()) {
    return;
  }
  if (aAction.mKey ==
      mozilla::Some(mozilla::dom::MediaControlKey::Focus)) {
    nsCOMPtr<nsIZenEngineMediaDelegate> media = do_QueryInterface(mDelegate);
    if (media) {
      media->OnMediaFocusRequested();
    }
    return;
  }
  cefhost::MediaAction action;
  double value;
  if (ToHostAction(aAction, action, value)) {
    Send(cefhost::SendMediaAction(mId, action, value));
  }
}

void CefView::EndMedia() {
  mSessionHasPip = false;
  if (mMedia) {
    mMedia->SetPictureInPicture(false);
    mMedia->Shutdown();
  }
  if (!mInPictureInPicture) {
    return;
  }
  mInPictureInPicture = false;
  mCanvas[cefhost::kLayerPip] = nullptr;
  mLastFrame[cefhost::kLayerPip] = nullptr;
  nsCOMPtr<nsIZenEngineMediaDelegate> media = do_QueryInterface(mDelegate);
  if (media) {
    media->OnPictureInPictureChange(false, false, 0, 0);
  }
}

NS_IMETHODIMP
CefView::GetMediaController(mozilla::dom::MediaController** aController) {
  RefPtr<mozilla::dom::MediaController> controller =
      mMedia ? mMedia->Controller() : nullptr;
  controller.forget(aController);
  return NS_OK;
}

NS_IMETHODIMP
CefView::GetMediaSessionSupported(bool* aSupported) {
  *aSupported =
      Alive() && mBackend->MayHaveCapability(cefhost::kCapMediaSession);
  return NS_OK;
}

NS_IMETHODIMP
CefView::GetPictureInPictureSupported(bool* aSupported) {
  *aSupported = Alive() && mBackend->MayHaveCapability(cefhost::kCapPip);
  return NS_OK;
}

NS_IMETHODIMP
CefView::GetMediaSessionHasPictureInPicture(bool* aHas) {
  bool supported = false;
  GetPictureInPictureSupported(&supported);
  *aHas = supported && mSessionHasPip;
  return NS_OK;
}

NS_IMETHODIMP
CefView::EnterPictureInPictureFromMediaSession() {
  ENSURE_ALIVE();
  NS_ENSURE_TRUE(mSessionHasPip, NS_ERROR_NOT_AVAILABLE);
  Send(cefhost::SendMediaAction(mId, cefhost::MediaAction::EnterPip));
  return NS_OK;
}

NS_IMETHODIMP
CefView::EnterPictureInPicture(double aX, double aY) {
  ENSURE_ALIVE();
  NS_ENSURE_TRUE(mBackend->MayHaveCapability(cefhost::kCapPip),
                 NS_ERROR_NOT_IMPLEMENTED);
  Send(cefhost::PipEnter(mId, aX, aY));
  return NS_OK;
}

NS_IMETHODIMP
CefView::AttachPictureInPicture(Element* aCanvas) {
  NS_ENSURE_TRUE(!aCanvas || HTMLCanvasElement::FromNodeOrNull(aCanvas),
                 NS_ERROR_INVALID_ARG);
  mCanvas[cefhost::kLayerPip] = aCanvas;
  Draw(cefhost::kLayerPip);
  return NS_OK;
}

// Like the messages below, for a video that is in picture-in-picture, so the
// host is known to understand them.
NS_IMETHODIMP
CefView::SetPictureInPictureSize(uint32_t aWidth, uint32_t aHeight) {
  if (Alive() && mInPictureInPicture && aWidth && aHeight) {
    Send(cefhost::PipSize(mId, aWidth, aHeight));
  }
  return NS_OK;
}

NS_IMETHODIMP
CefView::TogglePictureInPicturePlayback() {
  if (Alive() && mInPictureInPicture) {
    Send(cefhost::PipTogglePlayback(mId));
  }
  return NS_OK;
}

NS_IMETHODIMP
CefView::ClosePictureInPicture(bool aPause) {
  if (Alive() && mInPictureInPicture) {
    Send(cefhost::PipClose(mId, aPause));
  }
  return NS_OK;
}

void CefView::OnCrashed(const nsACString& aReason) {
  if (!Alive()) {
    return;
  }
  VIEW_LOG("view %u crashed: %s", mId, PromiseFlatCString(aReason).get());
  // A renderer crash leaves the host running: free the browser there.
  CancelContextMenu();
  CancelTimers();
  EndMedia();
  Send(cefhost::CloseView(mId));
  mDead = true;
  UpdateVsync();
  UpdateAccessibility();
  nsCOMPtr<nsIZenEngineViewDelegate> d = mDelegate;
  if (!d) {
    return;
  }
  if (nsCOMPtr<nsIZenEngineLifecycleDelegate> crash = do_QueryInterface(d)) {
    crash->OnCrashed(aReason);
  } else {
    d->OnLoadError(-1, mURL, u"This tab crashed."_ns);
  }
}

}  // namespace zen
