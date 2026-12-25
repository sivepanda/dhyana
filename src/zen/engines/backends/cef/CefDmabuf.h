/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef mozilla_zen_CefDmabuf_h
#define mozilla_zen_CefDmabuf_h

#include "CefHostMessages.h"
#include "mozilla/Mutex.h"
#include "mozilla/NotNull.h"
#include "mozilla/RefPtr.h"
#include "mozilla/UniquePtrExtensions.h"
#include "nsTArray.h"

class DMABufSurface;

namespace mozilla::gfx {
class FileHandleWrapper;
}
namespace mozilla::layers {
class Image;
}

namespace zen {

/**
 * @brief One generation of a view layer's dmabuf ring: the GPU frame path
 * (M2, HOST_PROTOCOL.md "dmabuf path").
 *
 * The host sends each slot's buffers once (FRAME_DMABUF_SETUP, I/O thread);
 * each slot is imported once as a DMABufSurface, on the main thread when it
 * is first shown, and shown as a DMABUFSurfaceImage: the compositor samples
 * the buffer directly, with no copy. A slot is acked back to the host once
 * nothing uses it any more, the compositor included (IsReleased).
 */
class CefDmabufRing final {
 public:
  NS_INLINE_DECL_THREADSAFE_REFCOUNTING(CefDmabufRing)

  static constexpr uint32_t kMaxSlots = 8;

  CefDmabufRing(uint32_t aGeneration, uint32_t aRingSize, uint32_t aWidth,
                uint32_t aHeight, uint32_t aFourcc, uint64_t aModifier);

  uint32_t Generation() const { return mGeneration; }
  uint32_t RingSize() const { return mRingSize; }
  uint32_t Width() const { return mWidth; }
  uint32_t Height() const { return mHeight; }
  bool Matches(uint32_t aRingSize, uint32_t aWidth, uint32_t aHeight,
               uint32_t aFourcc, uint64_t aModifier) const {
    return aRingSize == mRingSize && aWidth == mWidth && aHeight == mHeight &&
           aFourcc == mFourcc && aModifier == mModifier;
  }

  /** Stores a slot's buffers. Any thread. */
  bool SetSlot(uint32_t aSlot, nsTArray<mozilla::UniqueFileHandle>&& aFds,
               const nsTArray<cefhost::DmabufPlane>& aPlanes);
  bool HasSlot(uint32_t aSlot);

  /**
   * The slot as an image the compositor can show without a copy, importing
   * it on first use. aFence (may be empty): the host's sync_file fence for
   * this frame, which goes to whatever reads the image (the compositor's
   * GL, or the native layer commit). Null if it can't be imported (then nothing from this
   * ring will show: fall back to shm). Main thread.
   */
  already_AddRefed<mozilla::layers::Image> ImageFor(
      uint32_t aSlot, mozilla::UniqueFileHandle aFence);

  /** Nothing uses the slot's buffer any more. Main thread. */
  bool IsReleased(uint32_t aSlot);

  /**
   * Lets go of all buffers but slot aSlot's (-1: of all), once the host gave
   * the ring up and won't write to it again. Images made from it keep theirs.
   * Main thread.
   */
  void KeepOnly(int32_t aSlot);

  /** Whether dmabufs can be imported in this process at all. */
  static bool CanImport();

 private:
  ~CefDmabufRing();

  struct Slot {
    nsTArray<mozilla::NotNull<RefPtr<mozilla::gfx::FileHandleWrapper>>> mFds;
    nsTArray<cefhost::DmabufPlane> mPlanes;
    RefPtr<DMABufSurface> mSurface;  // main thread
    bool mFailed = false;            // main thread
  };

  const uint32_t mGeneration;
  const uint32_t mRingSize;
  const uint32_t mWidth;
  const uint32_t mHeight;
  const uint32_t mFourcc;
  const uint64_t mModifier;
  mozilla::Mutex mLock{"CefDmabufRing::mLock"};
  Slot mSlots[kMaxSlots] MOZ_GUARDED_BY(mLock);
};

}  // namespace zen

#endif  // mozilla_zen_CefDmabuf_h
