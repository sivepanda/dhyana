/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "CefView.h"

#include "CefBackend.h"
#include "CefHostMessages.h"
#include "js/PropertyAndElement.h"
#include "jsapi.h"
#include "mozilla/Logging.h"
#include "mozilla/TimeStamp.h"
#include "mozilla/dom/CanvasRenderingContextHelper.h"
#include "mozilla/dom/Document.h"
#include "mozilla/dom/Element.h"
#include "mozilla/dom/HTMLCanvasElement.h"
#include "mozilla/dom/ImageBitmap.h"
#include "mozilla/dom/ImageBitmapRenderingContext.h"
#include "mozilla/dom/Promise.h"
#include "mozilla/dom/ScriptSettings.h"
#include "mozilla/gfx/2D.h"
#include "nsGkAtoms.h"
#include "nsPrintfCString.h"
#include "xpcpublic.h"

namespace zen {

using mozilla::ErrorResult;
using mozilla::dom::AutoJSAPI;
using mozilla::dom::CanvasContextType;
using mozilla::dom::Element;
using mozilla::dom::HTMLCanvasElement;
using mozilla::dom::ImageBitmap;
using mozilla::dom::ImageBitmapRenderingContext;
using mozilla::dom::Promise;
using Kind = cefhost::InMessage::Kind;

static mozilla::LazyLogModule gViewLog("ZenCefHost");
#define VIEW_LOG(...) MOZ_LOG(gViewLog, mozilla::LogLevel::Debug, (__VA_ARGS__))

NS_IMPL_CYCLE_COLLECTION_CLASS(CefView)

NS_IMPL_CYCLE_COLLECTION_TRAVERSE_BEGIN(CefView)
  NS_IMPL_CYCLE_COLLECTION_TRAVERSE(mContext, mDelegate)
  for (auto& canvas : tmp->mCanvas) {
    ImplCycleCollectionTraverse(cb, canvas, "mCanvas", 0);
  }
NS_IMPL_CYCLE_COLLECTION_TRAVERSE_END

NS_IMPL_CYCLE_COLLECTION_UNLINK_BEGIN(CefView)
  NS_IMPL_CYCLE_COLLECTION_UNLINK(mContext, mDelegate)
  for (auto& canvas : tmp->mCanvas) {
    canvas = nullptr;
  }
NS_IMPL_CYCLE_COLLECTION_UNLINK_END

NS_IMPL_CYCLE_COLLECTING_ADDREF(CefView)
NS_IMPL_CYCLE_COLLECTING_RELEASE(CefView)

NS_INTERFACE_MAP_BEGIN_CYCLE_COLLECTION(CefView)
  NS_INTERFACE_MAP_ENTRY(nsIZenEngineView)
  NS_INTERFACE_MAP_ENTRY(nsIZenEngineIME)
  NS_INTERFACE_MAP_ENTRY(nsIZenEngineSurface)
  NS_INTERFACE_MAP_ENTRY_AMBIGUOUS(nsISupports, nsIZenEngineView)
NS_INTERFACE_MAP_END

CefView::CefView(CefBackend* aBackend, uint32_t aId,
                 nsIZenEngineContext* aContext, const nsACString& aInitialURL)
    : mBackend(aBackend),
      mId(aId),
      mContext(aContext),
      mInitialURL(aInitialURL) {}

CefView::~CefView() {
  if (!mClosed) {
    Close();
  }
}

void CefView::InitState(double aWidth, double aHeight, double aDpr,
                        bool aActive) {
  mWidth = aWidth;
  mHeight = aHeight;
  mDpr = aDpr;
  mActive = aActive;
  // CreateView has no "active" field: the host creates the browser hidden
  // and waits for SET_ACTIVE.
  Send(cefhost::SetActive(mId, aActive));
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
  return NS_OK;
}

NS_IMETHODIMP
CefView::SetActive(bool aActive) {
  ENSURE_ALIVE();
  if (aActive != mActive) {
    mActive = aActive;
    Send(cefhost::SetActive(mId, aActive));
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
  Send(std::move(*msg));
  return NS_OK;
}

NS_IMETHODIMP
CefView::SendWheel(double aX, double aY, double aDeltaX, double aDeltaY,
                   uint32_t aDeltaMode, uint32_t aModifiers) {
  ENSURE_ALIVE();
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

// Lifetime
// --------

NS_IMETHODIMP
CefView::Close() {
  if (mClosed) {
    return NS_OK;
  }
  Send(cefhost::CloseView(mId));
  mClosed = true;
  mDelegate = nullptr;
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
CefView::AttachSurface(Element* aMain, Element* aPopup) {
  NS_ENSURE_TRUE(!mClosed, NS_ERROR_NOT_AVAILABLE);
  NS_ENSURE_TRUE(HTMLCanvasElement::FromNodeOrNull(aMain),
                 NS_ERROR_INVALID_ARG);
  NS_ENSURE_TRUE(!aPopup || HTMLCanvasElement::FromNodeOrNull(aPopup),
                 NS_ERROR_INVALID_ARG);
  mCanvas[cefhost::kLayerMain] = aMain;
  mCanvas[cefhost::kLayerPopup] = aPopup;
  UpdatePopupCanvas();
  for (uint32_t layer = 0; layer < cefhost::kLayerCount; ++layer) {
    Draw(layer);
  }
  return NS_OK;
}

NS_IMETHODIMP
CefView::DetachSurface() {
  for (auto& canvas : mCanvas) {
    canvas = nullptr;
  }
  return NS_OK;
}

NS_IMETHODIMP
CefView::GetFrameCount(uint32_t* aCount) {
  *aCount = mFrameCount;
  return NS_OK;
}

NS_IMETHODIMP
CefView::GetCrashed(bool* aCrashed) {
  *aCrashed = mDead;
  return NS_OK;
}

bool CefView::Draw(uint32_t aLayer) {
  auto* canvas = HTMLCanvasElement::FromNodeOrNull(mCanvas[aLayer]);
  RefPtr<mozilla::gfx::SourceSurface> surface = mLastFrame[aLayer];
  if (!canvas || !surface ||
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
  mLastFrame[aLayer] = std::move(aFrame.mSurface);
  mozilla::TimeStamp start = mozilla::TimeStamp::Now();
  bool drawn = Draw(aLayer);
  VIEW_LOG("view %u: presented layer %u in %.2f ms", mId, aLayer,
           (mozilla::TimeStamp::Now() - start).ToMilliseconds());
  if (aLayer != cefhost::kLayerMain) {
    return;
  }
  ++mFrameCount;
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
    case Kind::RendererGone:
      OnCrashed(aMsg.mReason);
      break;
    case Kind::ViewClosed:
      // The host already dropped the browser; nothing to send back.
      mDead = true;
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
      UpdatePopupCanvas();
      break;
    default:
      // ViewCreated, ImeRange: nothing for M1.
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

void CefView::OnCrashed(const nsACString& aReason) {
  if (!Alive()) {
    return;
  }
  VIEW_LOG("view %u crashed: %s", mId, PromiseFlatCString(aReason).get());
  // A renderer crash leaves the host running: free the browser there.
  Send(cefhost::CloseView(mId));
  mDead = true;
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
