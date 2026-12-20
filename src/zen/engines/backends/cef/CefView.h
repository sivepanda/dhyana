/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef mozilla_zen_CefView_h
#define mozilla_zen_CefView_h

#include "CefHost.h"
#include "mozilla/RefPtr.h"
#include "mozilla/nsZenEngineHistoryEntry.h"
#include "nsCOMPtr.h"
#include "nsCycleCollectionParticipant.h"
#include "nsIZenEngineContext.h"
#include "nsIZenEngineSurface.h"
#include "nsIZenEngineView.h"
#include "nsIZenEngineViewDelegate.h"
#include "nsString.h"
#include "nsTArray.h"

namespace mozilla::dom {
class Element;
}

namespace zen {

class CefBackend;

/**
 * @brief A Blink page in dhanya-cef-host, seen from Gecko.
 *
 * Every nsIZenEngineView call becomes a protocol message; nothing waits for
 * an answer. The state getters (history, URL, title, canGoBack) return what
 * the host last reported. Host messages arrive on the main thread and go to
 * the delegate one to one. Frames are pushed into the canvases set with
 * attachSurface (nsIZenEngineSurface).
 *
 * After the host dies the view is dead: calls throw NS_ERROR_NOT_AVAILABLE,
 * and the delegate got onCrashed once (nsIZenEngineLifecycleDelegate).
 */
class CefView final : public nsIZenEngineView,
                      public nsIZenEngineIME,
                      public nsIZenEngineSurface {
 public:
  NS_DECL_CYCLE_COLLECTING_ISUPPORTS
  NS_DECL_CYCLE_COLLECTION_CLASS_AMBIGUOUS(CefView, nsIZenEngineView)
  NS_DECL_NSIZENENGINEVIEW
  NS_DECL_NSIZENENGINEIME
  NS_DECL_NSIZENENGINESURFACE

  CefView(CefBackend* aBackend, uint32_t aId, nsIZenEngineContext* aContext,
          const nsACString& aInitialURL);

  uint32_t Id() const { return mId; }

  /** Records what CreateView already told the host. */
  void InitState(double aWidth, double aHeight, double aDpr, bool aActive);

  // From CefBackend, main thread.
  void HandleMessage(cefhost::InMessage& aMsg);
  void PresentFrame(uint32_t aLayer, CefFrame&& aFrame);
  void OnCrashed(const nsACString& aReason);

 private:
  ~CefView();

  bool Alive() const { return !mClosed && !mDead; }
  void Send(cefhost::OutMessage&& aMsg);
  /** Draws the layer's last frame into its canvas, if both exist. */
  bool Draw(uint32_t aLayer);
  void UpdatePopupCanvas();
  void HandleNewWindowRequest(const cefhost::InMessage& aMsg);
  void HandleContextMenu(const cefhost::InMessage& aMsg);
  /** Answers the open context menu request, if any, with Cancel. */
  void CancelContextMenu();
  /** DEVICE_CHOOSER_* messages (CefDeviceChooser.cpp). */
  void HandleDeviceChooser(const cefhost::InMessage& aMsg);

  RefPtr<CefBackend> mBackend;
  const uint32_t mId;
  nsCOMPtr<nsIZenEngineContext> mContext;
  nsCOMPtr<nsIZenEngineViewDelegate> mDelegate;
  RefPtr<mozilla::dom::Element> mCanvas[cefhost::kLayerCount];
  RefPtr<mozilla::gfx::SourceSurface> mLastFrame[cefhost::kLayerCount];

  // Reported by the host.
  nsTArray<RefPtr<nsZenEngineHistoryEntry>> mEntries;
  int32_t mIndex = -1;
  nsCString mURL;
  nsString mTitle;
  bool mCanGoBack = false;
  bool mCanGoForward = false;

  // Sent to the host, to drop repeats.
  double mWidth = 0, mHeight = 0, mDpr = 1;
  bool mActive = false;

  /** CreateView carried this URL; the element's loadURI of the same URL
   * right after is not sent again. Cleared by the first URL change. */
  nsCString mInitialURL;

  // Popup layer, CSS px relative to the view.
  bool mPopupShown = false;
  double mPopupX = 0, mPopupY = 0, mPopupW = 0, mPopupH = 0;

  /** The context menu request not answered yet. The host keeps one per
   * view; a newer request replaces (and cancels) the older. */
  mozilla::Maybe<uint32_t> mMenuRequest;

  /** The device chooser not answered yet (one per view). */
  mozilla::Maybe<uint32_t> mChooserRequest;

  uint32_t mFrameCount = 0;
  bool mFirstPaint = false;
  bool mClosed = false;
  bool mDead = false;
};

}  // namespace zen

#endif  // mozilla_zen_CefView_h
