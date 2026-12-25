/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef mozilla_zen_CefHost_h
#define mozilla_zen_CefHost_h

#include "CefDmabuf.h"
#include "CefHostChannel.h"
#include "CefHostMessages.h"
#include "mozilla/Mutex.h"
#include "mozilla/TimeStamp.h"
#include "mozilla/RefPtr.h"
#include "mozilla/UniquePtr.h"
#include "mozilla/gfx/2D.h"
#include "nsRegion.h"
#include "nsClassHashtable.h"
#include "nsTHashMap.h"

namespace mozilla::gfx {
class SourceSurfaceSharedData;
}

namespace zen {

class CefBackend;

/** A frame copied out of the host's shm, ready to show. */
struct CefFrame {
  RefPtr<mozilla::gfx::SourceSurface> mSurface;
  int32_t mRingIndex = -1;  // which of its mapping's surfaces (CefHost)
  nsTArray<cefhost::Rect> mDirty;
  // A dmabuf frame instead (mSurface is null): slot mDmabufSlot of mDmabuf.
  RefPtr<CefDmabufRing> mDmabuf;
  int32_t mDmabufSlot = -1;
  /** sync_file fence of the host's copy into the slot, if it sent one. */
  mozilla::UniqueFileHandle mFence;
  // For frame stats (nsIZenEngineSurface.frameStats).
  mozilla::TimeStamp mReceived;  // the frame message reached the I/O thread
  double mCopyMs = 0;            // getting it into mSurface, I/O thread
  uint32_t mSuperseded = 0;      // newer frames replaced it before delivery
};

/**
 * @brief One running dhyana-cef-host process and its socket.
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
   * @param aPrivacyPolicy sent right after HELLO; Chromium starts with it
   */
  static already_AddRefed<CefHost> Launch(CefBackend* aOwner,
                                          const nsACString& aRootCache,
                                          const nsACString& aPrivacyPolicy,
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

  /**
   * A view was hidden: the host freed its page's and popup's buffers and
   * starts new ones with the next frame, so let go of them here too. What is
   * shown or waits to be shown keeps its own buffer. Main thread.
   */
  void TrimHiddenView(uint32_t aViewId);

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
  void HandleDmabufSetup(cefhost::InMessage& aMsg);
  void HandleDmabuf(cefhost::InMessage& aMsg);
  /** Acks a dmabuf frame that will never be shown. Any thread. */
  void DropDmabufFrame(uint32_t aViewId, uint32_t aLayer,
                       const CefFrame& aFrame);

  // Main thread.
  void Deliver(mozilla::UniquePtr<cefhost::InMessage> aMsg);
  void DeliverFrames(uint32_t aViewId);
  void DeliverDeath();
  void Teardown();

  /**
   * Surfaces a mapping's frames are copied into, reused frame after frame
   * (no allocation per frame). Each keeps the damage it hasn't caught up
   * with yet, so a frame copies only that and tells WebRender to upload only
   * that (SourceSurfaceSharedData::Invalidate). The one on screen is never
   * written; of the others the least recently shown is, which gives the
   * compositor a frame of slack to finish reading a surface it was shown.
   * Guarded by mFrameLock, except the copy into the surface being written,
   * which nothing else touches while it is out of the pending slot.
   */
  static constexpr uint32_t kRingSize = 3;
  struct Ring {
    RefPtr<mozilla::gfx::SourceSurfaceSharedData> mSurfaces[kRingSize];
    mozilla::gfx::IntRegion mDamage[kRingSize];
    uint64_t mShownAt[kRingSize] = {};
    int32_t mFront = -1;
    uint64_t mShows = 0;
  };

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
    Ring mRing;

   private:
    ~ShmMapping();
  };

  struct PendingFrames {
    mozilla::Maybe<CefFrame> mLayers[cefhost::kLayerCount];
    /** The mapping each pending frame's surface belongs to. */
    RefPtr<ShmMapping> mMaps[cefhost::kLayerCount];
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
  // By pointer: a hashtable's own entries can't be larger than 255 bytes.
  nsClassHashtable<nsUint32HashKey, PendingFrames> mPending
      MOZ_GUARDED_BY(mFrameLock);
  nsTHashMap<uint64_t, RefPtr<CefDmabufRing>> mDmabuf
      MOZ_GUARDED_BY(mFrameLock);
};

}  // namespace zen

#endif  // mozilla_zen_CefHost_h
