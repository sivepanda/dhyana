/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef mozilla_zen_CefHost_h
#define mozilla_zen_CefHost_h

#include "CefHostChannel.h"
#include "CefHostMessages.h"
#include "mozilla/Mutex.h"
#include "mozilla/RefPtr.h"
#include "mozilla/UniquePtr.h"
#include "mozilla/gfx/2D.h"
#include "nsTHashMap.h"

namespace zen {

class CefBackend;

/** A frame copied out of the host's shm, ready to show. */
struct CefFrame {
  RefPtr<mozilla::gfx::SourceSurface> mSurface;
  nsTArray<cefhost::Rect> mDirty;
};

/**
 * @brief One running dhanya-cef-host process and its socket.
 *
 * Created by CefBackend on the first view; a new one replaces it after a
 * crash. Messages are decoded on the channel's I/O thread. Frames are copied
 * there too, out of the host's memfd into a Gecko-owned surface, and acked
 * at once; the newest frame per view and layer waits for the main thread,
 * older ones are dropped. Every other message is forwarded to the main
 * thread in order.
 */
class CefHost final : public CefHostChannel::Listener {
 public:
  NS_INLINE_DECL_THREADSAFE_REFCOUNTING(CefHost)

  /**
   * Starts the host. Main thread.
   * @param aRootCache <profile>/engines/blink
   */
  static already_AddRefed<CefHost> Launch(CefBackend* aOwner,
                                          const nsACString& aRootCache,
                                          nsresult* aRv);

  /** Wraps an already connected socket, with no process (gtests). */
  static already_AddRefed<CefHost> ConnectForTesting(
      CefBackend* aOwner, mozilla::UniqueFileHandle aSocket);

  /** Any thread. Dropped silently once the host is gone. */
  void Send(cefhost::OutMessage&& aMessage);

  /**
   * Asks the host to quit (SHUTDOWN, then EOF) and makes sure it does:
   * SIGKILL after 2 s. Main thread. No owner callback afterwards.
   */
  void Shutdown();

  /** SIGKILL, as a crash would. The owner hears about it as a death. */
  void Kill();

  int32_t Pid() const { return mPid; }

  /** Drops the frame buffers of a closed view. Main thread. */
  void ForgetView(uint32_t aViewId);

  /** The newest frame of a view's layer, if one arrived since the last
   * call. Main thread. */
  mozilla::Maybe<CefFrame> TakeFrame(uint32_t aViewId, uint32_t aLayer);

 private:
  CefHost(CefBackend* aOwner, int32_t aPid);
  ~CefHost();

  // CefHostChannel::Listener, I/O thread.
  void OnChannelMessage(const uint8_t* aData, size_t aLength,
                        nsTArray<mozilla::UniqueFileHandle>&& aFds) override;
  void OnChannelClosed() override;

  void HandleShmSetup(cefhost::InMessage& aMsg);
  void HandleShm(cefhost::InMessage& aMsg);

  // Main thread.
  void Deliver(mozilla::UniquePtr<cefhost::InMessage> aMsg);
  void DeliverFrames(uint32_t aViewId);
  void DeliverDeath();
  void Teardown();

  /** One mapped memfd: two halves of one generation of a layer. */
  struct ShmMapping {
    NS_INLINE_DECL_THREADSAFE_REFCOUNTING(ShmMapping)
    uint8_t* mAddr = nullptr;
    size_t mLength = 0;
    uint32_t mGeneration = 0;
    uint32_t mWidth = 0;
    uint32_t mHeight = 0;
    uint32_t mStride = 0;
    uint64_t mHalfSize = 0;

   private:
    ~ShmMapping();
  };

  struct PendingFrames {
    mozilla::Maybe<CefFrame> mLayers[cefhost::kLayerCount];
    bool mScheduled = false;
  };

  static uint64_t ShmKey(uint32_t aViewId, uint32_t aLayer) {
    return (uint64_t(aViewId) << 8) | aLayer;
  }

  CefBackend* mOwner;  // Main thread; null after Shutdown().
  const int32_t mPid;  // 0 for ConnectForTesting
  RefPtr<CefHostChannel> mChannel;
  bool mTornDown = false;

  mozilla::Mutex mFrameLock{"CefHost::mFrameLock"};
  nsTHashMap<uint64_t, RefPtr<ShmMapping>> mShm MOZ_GUARDED_BY(mFrameLock);
  nsTHashMap<uint32_t, PendingFrames> mPending MOZ_GUARDED_BY(mFrameLock);
};

}  // namespace zen

#endif  // mozilla_zen_CefHost_h
