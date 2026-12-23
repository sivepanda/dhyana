/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Frame transport of dhyana-cef-host: the memfd double buffer (CPU path) and
// the dmabuf ring (GPU path). No CEF types here; HostView adapts them.
// Everything runs on the CEF UI thread.

#ifndef DhyanaHostFrames_h
#define DhyanaHostFrames_h

#include <stddef.h>
#include <stdint.h>

#include <vector>

namespace dhyana {

struct IRect {
  int x = 0, y = 0, w = 0, h = 0;
  bool Empty() const { return w <= 0 || h <= 0; }
};

// Damage since some point: a short rect list that degrades to its bounds.
class Damage {
 public:
  void Add(const IRect& aRect);
  void AddAll(int aW, int aH) { Clear(); Add(IRect{0, 0, aW, aH}); }
  void Clear() { mRects.clear(); }
  bool Empty() const { return mRects.empty(); }
  const std::vector<IRect>& Rects() const { return mRects; }
  IRect Bounds() const;

 private:
  std::vector<IRect> mRects;
};

// CPU path: one memfd with two halves per layer (HOST_PROTOCOL.md, Frames).
class ShmLayer {
 public:
  ShmLayer(uint32_t aViewId, uint32_t aLayer)
      : mViewId(aViewId), mLayer(aLayer) {}
  ~ShmLayer() { Release(); }
  ShmLayer(const ShmLayer&) = delete;
  ShmLayer& operator=(const ShmLayer&) = delete;

  void SetViewId(uint32_t aViewId) { mViewId = aViewId; }

  // A frame from OnPaint: aBuffer is aW x aH BGRA, stride aW * 4, valid only
  // during the call. aDirty is in device px.
  void Paint(const void* aBuffer, int aW, int aH,
             const std::vector<IRect>& aDirty);

  // Gecko released a half. May send the frame held back for it.
  void Ack(uint32_t aGeneration, uint32_t aHalf);

  // Forget the buffer (layer hidden, view closed). The next Paint sets up a
  // new generation.
  void Release();

  uint64_t FramesSent() const { return mFramesSent; }
  uint64_t FramesHeld() const { return mFramesHeld; }

 private:
  bool Setup(int aW, int aH);
  void Write(const uint8_t* aSrc, uint32_t aSrcStride, int aHalf);
  void Send(int aHalf);

  uint32_t mViewId;
  uint32_t mLayer;
  uint32_t mGeneration = 0;
  int mW = 0, mH = 0;
  uint32_t mStride = 0;
  size_t mHalfSize = 0;
  uint8_t* mMap = nullptr;
  size_t mMapSize = 0;
  bool mBusy[2] = {false, false};
  int mLastSent = 1;
  IRect mStale[2];  // bounds of what each half is missing
  Damage mPending;  // what changed since the last frame Gecko got
  // The newest frame while both halves are busy.
  std::vector<uint8_t> mShadow;
  bool mShadowValid = false;
  uint64_t mFramesSent = 0, mFramesHeld = 0;
};

// GPU path. GpuInit() once at startup (main thread == CEF UI thread) before
// any DmabufLayer is used; it dlopens EGL and GBM, so the host has no link
// dependency on them.
bool GpuInit();
bool GpuAvailable();

struct DmabufSource {
  int width = 0, height = 0;
  uint32_t fourcc = 0;
  uint64_t modifier = 0;
  int planeCount = 0;
  int fds[4] = {-1, -1, -1, -1};
  uint32_t strides[4] = {};
  uint64_t offsets[4] = {};
};

class DmabufLayer {
 public:
  DmabufLayer(uint32_t aViewId, uint32_t aLayer)
      : mViewId(aViewId), mLayer(aLayer) {}
  ~DmabufLayer() { Release(); }
  DmabufLayer(const DmabufLayer&) = delete;
  DmabufLayer& operator=(const DmabufLayer&) = delete;

  void SetViewId(uint32_t aViewId) { mViewId = aViewId; }

  // From OnAcceleratedPaint: copies aSrc into a free ring slot on the GPU
  // and sends it. With no free slot the frame is dropped and NeedsRepaint().
  void Paint(const DmabufSource& aSrc, const std::vector<IRect>& aDirty);

  // Returns true when the caller should ask CEF for a new frame.
  bool Ack(uint32_t aGeneration, uint32_t aSlot);

  void Release();

  uint64_t FramesSent() const { return mFramesSent; }
  uint64_t FramesDropped() const { return mFramesDropped; }

 private:
  struct Slot;
  bool Setup(const DmabufSource& aSrc);

  uint32_t mViewId;
  uint32_t mLayer;
  uint32_t mGeneration = 0;
  int mW = 0, mH = 0;
  uint32_t mFourcc = 0;
  uint64_t mSrcModifier = 0;
  std::vector<Slot*> mSlots;
  uint32_t mNextSlot = 0;
  bool mNeedsRepaint = false;
  Damage mPending;
  uint64_t mFramesSent = 0, mFramesDropped = 0, mFencesSent = 0;
};

}  // namespace dhyana

#endif
