/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef mozilla_zen_CefBackend_h
#define mozilla_zen_CefBackend_h

#include "mozilla/UniquePtrExtensions.h"
#include "nsCOMPtr.h"
#include "nsIZenCefPrivacy.h"
#include "nsIObserver.h"
#include "nsIZenEngineBackend.h"
#include "nsIZenEngineContext.h"
#include "nsIZenEngineSurface.h"
#include "nsIZenEngineUI.h"
#include "nsString.h"
#include "nsTHashMap.h"

namespace zen {

class CefHost;
class CefVsync;
class CefView;
namespace cefhost {
struct InMessage;
struct OutMessage;
}  // namespace cefhost

/** @brief A Blink data context: one per (container, private) pair. */
class CefContext final : public nsIZenEngineContext {
 public:
  NS_DECL_ISUPPORTS
  NS_DECL_NSIZENENGINECONTEXT

  CefContext(uint32_t aUserContextId, bool aIsPrivate,
             const nsAString& aDataDir)
      : mUserContextId(aUserContextId),
        mIsPrivate(aIsPrivate),
        mDataDir(aDataDir) {}

  uint32_t UserContextId() const { return mUserContextId; }
  bool IsPrivate() const { return mIsPrivate; }

 private:
  ~CefContext() = default;

  const uint32_t mUserContextId;
  const bool mIsPrivate;
  const nsString mDataDir;
};

/**
 * @brief The "blink" engine: Blink through CEF, whose browser process runs
 * in dhyana-cef-host (HOST_PROTOCOL.md).
 *
 * Main thread only. Nothing is started until the first createView, which
 * launches the host. If the host dies, every view is told (the tab-crashed
 * path) and the next createView starts a new host. shutdown() (driven by
 * ZenEngineManager's idle timer) and xpcom-will-shutdown stop the host.
 */
class CefBackend final : public nsIZenEngineBackend,
                         public nsIZenCefBackendTesting,
                         public nsIZenCefPrivacy,
                         public nsIZenEngineUIChannel,
                         public nsIObserver {
 public:
  NS_DECL_ISUPPORTS
  NS_DECL_NSIZENENGINEBACKEND
  NS_DECL_NSIZENCEFBACKENDTESTING
  NS_DECL_NSIZENCEFPRIVACY
  NS_DECL_NSIZENENGINEUICHANNEL
  NS_DECL_NSIOBSERVER

  CefBackend();

  // From CefHost, main thread.
  void OnHostMessage(CefHost* aHost, cefhost::InMessage& aMsg);
  void OnHostFrames(CefHost* aHost, uint32_t aViewId);
  void OnHostGone(CefHost* aHost);

  // From CefView, main thread.
  void Send(cefhost::OutMessage&& aMsg);
  void ViewClosed(CefView* aView);
  /** See CefHost::TrimHiddenView. */
  void ViewHidden(CefView* aView);
  /** Sends CREATE_VIEW for aView's current id, size and context. */
  void SendCreateView(CefView* aView, const nsACString& aURL,
                      bool aWantsShared, uint32_t aFrameRate);
  /** Gives aView a new id (its host browser is gone or being replaced). */
  uint32_t RekeyView(CefView* aView);
  /**
   * The dmabuf path doesn't work here (no first frame, or Gecko can't
   * import the buffers): no view asks for it again this session, and aView
   * starts over on the shm path.
   */
  void SharedFramesFailed(CefView* aView, const char* aWhy);
  /** A view's frames follow Gecko's vsync while shown (CefVsync). */
  void UpdateVsync(uint32_t aViewId, bool aWants);
  /** Whether new views ask for vsync-driven frames. */
  bool WantsVsyncFrames() const;

  /** Whether new views ask the host for dmabuf frames; if not, why. */
  bool WantsSharedFrames(const char** aWhyNot = nullptr) const;
  /** A view for the DevTools of another view (SHOW_DEVTOOLS); the caller
   * sends the message. */
  already_AddRefed<CefView> CreateDevToolsView(nsIZenEngineContext* aContext);
  CefHost* Host() const { return mHost; }
  /** The host said it can. False before it answered. */
  bool HasCapability(uint32_t aCap) const {
    return mHostReady && (mCapabilities & aCap);
  }
  /** False only once the host answered Hello without the bit. */
  bool MayHaveCapability(uint32_t aCap) const {
    return !mHostReady || (mCapabilities & aCap);
  }

  /** Runs a backend on an existing socket instead of launching the host
   * (gtests: the other end plays the host). */
  void ConnectForTesting(mozilla::UniqueFileHandle aSocket);

 private:
  ~CefBackend();

  nsresult EnsureHost();
  void StopHost();
  /** Tells the browser UI that the process ended, by itself or not. */
  void NotifyHostGone();
  void AddShutdownObserver();
  void HandleUIEvent(const cefhost::InMessage& aMsg);

  nsString mProfileDir;
  /** Zen's privacy settings; void until set, and then no host starts. */
  nsCString mPrivacyPolicy = VoidCString();
  nsCOMPtr<nsIZenCefPrivacyDelegate> mPrivacyDelegate;
  RefPtr<CefHost> mHost;
  bool mHostReady = false;
  RefPtr<CefVsync> mVsync;
  /** From HELLO_REPLY; true until a host says otherwise. */
  bool mHostShared = true;
  /** The dmabuf path failed once this session. */
  bool mSharedBroken = false;
  uint32_t mCapabilities = 0;
  /** The pieces of a process-level browser UI message so far. */
  nsCString mUIText;
  bool mObserving = false;
  nsCString mCefVersion;
  uint32_t mNextViewId = 1;
  nsTHashMap<nsCStringHashKey, nsCOMPtr<nsIZenEngineContext>> mContexts;
  /** Open views, weak: a view removes itself in close() or its dtor. */
  nsTHashMap<uint32_t, CefView*> mViews;
};

}  // namespace zen

#endif  // mozilla_zen_CefBackend_h
