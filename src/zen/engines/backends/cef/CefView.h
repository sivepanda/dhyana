/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef mozilla_zen_CefView_h
#define mozilla_zen_CefView_h

#include "CefHost.h"
#include "mozilla/UniquePtr.h"
#include "mozilla/RefPtr.h"
#include "mozilla/nsZenEngineHistoryEntry.h"
#include "nsCOMPtr.h"
#include "nsCycleCollectionParticipant.h"
#include "nsITimer.h"
#include "nsIZenEngineContext.h"
#include "nsIZenEngineMedia.h"
#include "nsIZenEngineSurface.h"
#include "nsIZenEngineUI.h"
#include "nsIZenEngineView.h"
#include "nsIZenEngineViewDelegate.h"
#include "nsString.h"
#include "nsTArray.h"

namespace mozilla::layers {
class Image;
}
namespace mozilla::dom {
class Element;
struct MediaControlAction;
}

namespace zen {

class CefBackend;
class CefMedia;
class CefAccessibility;

/**
 * @brief A Blink page in dhyana-cef-host, seen from Gecko.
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
                      public nsIZenEngineSurface,
                      public nsIZenEngineUIChannel,
                      public nsIZenEngineMedia {
 public:
  NS_DECL_CYCLE_COLLECTING_ISUPPORTS
  NS_DECL_CYCLE_COLLECTION_CLASS_AMBIGUOUS(CefView, nsIZenEngineView)
  NS_DECL_NSIZENENGINEVIEW
  NS_DECL_NSIZENENGINEIME
  NS_DECL_NSIZENENGINESURFACE
  NS_DECL_NSIZENENGINEUICHANNEL
  NS_DECL_NSIZENENGINEMEDIA

  CefView(CefBackend* aBackend, uint32_t aId, nsIZenEngineContext* aContext,
          const nsACString& aInitialURL);

  uint32_t Id() const { return mId; }

  /** Records what CreateView will tell the host. */
  void InitState(double aWidth, double aHeight, double aDpr, bool aActive,
                 bool aWantsShared, uint32_t aFrameRate,
                 bool aExternalBeginFrame = false);
  bool ExternalBeginFrame() const { return mExternalBeginFrame; }
  /** SET_ACTIVE for the current state (CreateView has no such field). */
  void SendActive();
  /** Recreates the host browser on the shm frame path, at the current URL
   * (CefBackend::SharedFramesFailed). Page state is lost. */
  void RestartWithoutSharedFrames();

  nsIZenEngineContext* Context() const { return mContext; }
  double Width() const { return mWidth; }
  double Height() const { return mHeight; }
  double Dpr() const { return mDpr; }

  // For CefAccessibility.
  void Send(cefhost::OutMessage&& aMsg);
  bool IsActive() const { return mActive; }
  const nsCString& URL() const { return mURL; }
  /** The element the page shows in, which has the focus for it. */
  mozilla::dom::Element* Placeholder() const;
  /** Starts or stops the host's accessibility tree, as the state asks. */
  void UpdateAccessibility();
  void SendCaretBrowsing(bool aEnabled);
  /** The host sent nonsense: no accessibility until the next browser. */
  void AccessibilityFailed();

  // From CefBackend, main thread.
  void HandleMessage(cefhost::InMessage& aMsg);
  void PresentFrame(uint32_t aLayer, CefFrame&& aFrame);
  void OnCrashed(const nsACString& aReason);

 private:
  ~CefView();

  bool Alive() const { return !mClosed && !mDead; }
  /** Draws the layer's last frame into its canvas, if both exist. */
  bool Draw(uint32_t aLayer);
  void UpdatePopupCanvas();
  void HandleNewWindowRequest(const cefhost::InMessage& aMsg);
  void HandleContextMenu(const cefhost::InMessage& aMsg);
  void HandleUIEvent(const cefhost::InMessage& aMsg);
  void HandleMediaSession(const cefhost::MediaState& aState);
  /** A button of the media controls or a media key. */
  void OnMediaAction(const mozilla::dom::MediaControlAction& aAction);
  /** Ends the media session and picture-in-picture: the page is gone. */
  void EndMedia();
  /** The layer's shown dmabuf slot (if any) waits for the compositor to let
   * go of it, then goes back to the host. */
  void RetireDmabuf(uint32_t aLayer);
  /** Acks the retired slots nothing uses any more; polls for the rest. */
  void AckReleasedDmabufs();
  void ArmFirstFrameTimer();
  /** All of a ring's slots held by Gecko for long: the host can't paint. */
  void CheckDmabufStall();
  mozilla::TimeStamp mAllHeldSince;
  bool mWithholdForTesting = false;
  nsTArray<RefPtr<mozilla::layers::Image>> mWithheldForTesting;
  mozilla::TimeStamp mLastStallRecovery;
  /** Shows aImage (a dmabuf frame) in mVideo. False without a video. */
  bool ShowInVideo(mozilla::layers::Image* aImage);
  /** Which of mVideo and the main canvas shows ("gpu-frames"). */
  void SetVideoShown(bool aShown);
  void CancelTimers();
  /** Answers the open context menu request, if any, with Cancel. */
  void CancelContextMenu();
  /** DEVICE_CHOOSER_* messages (CefDeviceChooser.cpp). */
  void HandleDeviceChooser(const cefhost::InMessage& aMsg);
  /** The DevTools view, if it is still open. */
  CefView* LiveDevTools() const {
    return mDevTools && mDevTools->Alive() ? mDevTools.get() : nullptr;
  }

  RefPtr<CefBackend> mBackend;
  uint32_t mId;  // changes only in RestartWithoutSharedFrames
  nsCOMPtr<nsIZenEngineContext> mContext;
  nsCOMPtr<nsIZenEngineViewDelegate> mDelegate;
  RefPtr<mozilla::dom::Element> mCanvas[cefhost::kLayerCount];
  RefPtr<mozilla::dom::Element> mVideo;  // GPU frames of the main layer
  bool mVideoShown = false;
  mozilla::Maybe<mozilla::gfx::IntSize> mVideoSize;  // of the last frame in it
  RefPtr<mozilla::gfx::SourceSurface> mLastFrame[cefhost::kLayerCount];
  /** The layer's last dmabuf frame, shown instead of mLastFrame. */
  RefPtr<mozilla::layers::Image> mLastImage[cefhost::kLayerCount];

  // The dmabuf path.
  struct DmabufSlot {
    RefPtr<CefDmabufRing> mRing;
    uint32_t mSlot = 0;
    uint32_t mLayer = 0;
    mozilla::TimeStamp mRetired;  // when a newer frame replaced it
  };
  bool mWantsShared = false;
  bool mExternalBeginFrame = false;  // frames on Gecko's vsync (CefVsync)
  void UpdateVsync();
  bool mCreated = false;  // VIEW_CREATED came: the host browser exists
  uint32_t mFrameRate = 60;
  mozilla::Maybe<DmabufSlot> mShownDmabuf[cefhost::kLayerCount];
  nsTArray<DmabufSlot> mRetiredDmabufs;
  nsCOMPtr<nsITimer> mReleaseTimer;
  nsCOMPtr<nsITimer> mFirstFrameTimer;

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
  // What Gecko last asked for, to start over with before there is a URL.
  nsCString mRequestedURL;

  // Popup layer, CSS px relative to the view.
  bool mPopupShown = false;
  double mPopupX = 0, mPopupY = 0, mPopupW = 0, mPopupH = 0;

  /** The context menu request not answered yet. The host keeps one per
   * view; a newer request replaces (and cancels) the older. */
  mozilla::Maybe<uint32_t> mMenuRequest;
  /** The pieces of a browser UI message so far. */
  nsCString mUIText;

  /** The device chooser not answered yet (one per view). */
  mozilla::Maybe<uint32_t> mChooserRequest;

  struct Stat {
    double mSum = 0, mMax = 0;
    uint32_t mCount = 0;
    void Add(double aMs) {
      mSum += aMs;
      mMax = std::max(mMax, aMs);
      ++mCount;
    }
  };
  struct FrameStats {
    uint32_t mFrames = 0;
    uint32_t mDmabufFrames = 0;
    uint32_t mForcedAcks = 0;  // retired slots acked while still referenced
    Stat mRelease;             // retired -> nothing references it, ms
    uint32_t mMaxHeld = 0;     // most dmabuf slots Gecko held at once
    uint32_t mStallRecoveries = 0;  // see CheckDmabufStall
    uint32_t mSuperseded = 0;
    Stat mCopy, mDeliver, mPresent;
    nsTArray<double> mLatency;  // capped
  };
  FrameStats mStats;
  /** The first input sent since the last presented frame. */
  mozilla::TimeStamp mInputSent;
  void NoteInput() {
    if (mInputSent.IsNull()) {
      mInputSent = mozilla::TimeStamp::Now();
    }
  }
  /** Only while assistive technology runs. Only this may hold it for long. */
  RefPtr<CefAccessibility> mAccessibility;
  bool mAccessibilityFailed = false;
  uint32_t mAccessibilityUpdates = 0;  // messages received, for tests

  /** This view's DevTools (showDevTools), a view of its own. */
  RefPtr<CefView> mDevTools;

  /** Made with the first media session (nsIZenEngineMedia). */
  mozilla::UniquePtr<CefMedia> mMedia;
  bool mInPictureInPicture = false;
  bool mSessionHasPip = false;  // the session offers MediaAction::EnterPip

  uint32_t mFrameCount = 0;
  bool mFirstPaint = false;
  bool mClosed = false;
  bool mDead = false;
};

}  // namespace zen

#endif  // mozilla_zen_CefView_h
