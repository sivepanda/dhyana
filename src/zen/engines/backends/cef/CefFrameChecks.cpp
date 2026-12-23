/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "CefFrameChecks.h"

#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

// Gecko's Linux sysroot has glibc headers older than memfd seals.
#ifndef F_GET_SEALS
#  define F_GET_SEALS (1024 + 10)
#endif
#ifndef F_SEAL_SHRINK
#  define F_SEAL_SHRINK 0x0002
#endif

namespace zen::cefhost {

static bool SizeOk(uint32_t aWidth, uint32_t aHeight) {
  return aWidth && aHeight && aWidth <= kMaxFrameSide &&
         aHeight <= kMaxFrameSide;
}

const char* CheckShmSetup(const InMessage& aMsg, int aFd) {
  if (aMsg.mLayer >= kLayerCount) {
    return "bad layer";
  }
  if (!IsSupportedShmFormat(aMsg.mFormat)) {
    return "unsupported format";
  }
  if (!SizeOk(aMsg.mWidth, aMsg.mHeight)) {
    return "bad size";
  }
  const uint64_t rowBytes = uint64_t(aMsg.mWidth) * 4;
  if (aMsg.mStride < rowBytes || aMsg.mStride > rowBytes + 4096) {
    return "bad stride";
  }
  const uint64_t minHalf = uint64_t(aMsg.mStride) * aMsg.mHeight;
  if (aMsg.mHalfSize < minHalf || aMsg.mHalfSize > (uint64_t(1) << 31)) {
    return "bad half size";
  }
  // Both checked above, so this can't overflow.
  const uint64_t length = aMsg.mHalfSize * 2;
  struct stat st;
  if (aFd < 0 || fstat(aFd, &st) != 0 || !S_ISREG(st.st_mode)) {
    return "not a file";
  }
  // The seal first: once it can't shrink, the size checked next stays true.
  // Checked the other way round, the host could shrink the file between the
  // two checks and seal it afterwards (SIGBUS under Gecko's mapping).
  int seals = fcntl(aFd, F_GET_SEALS);
  if (seals < 0 || !(seals & F_SEAL_SHRINK)) {
    return "memfd not sealed against shrinking";
  }
  if (fstat(aFd, &st) != 0 || uint64_t(st.st_size) < length) {
    return "memfd shorter than its halves";
  }
  return nullptr;
}

// DRM fourccs of the 8-bit RGBA formats CEF paints in.
static bool IsSupportedFourcc(uint32_t aFourcc) {
  constexpr auto fourcc = [](char a, char b, char c, char d) {
    return uint32_t(a) | uint32_t(b) << 8 | uint32_t(c) << 16 |
           uint32_t(d) << 24;
  };
  return aFourcc == fourcc('A', 'R', '2', '4') ||
         aFourcc == fourcc('X', 'R', '2', '4') ||
         aFourcc == fourcc('A', 'B', '2', '4') ||
         aFourcc == fourcc('X', 'B', '2', '4');
}

const char* CheckDmabufSetup(const InMessage& aMsg, uint32_t aMaxSlots) {
  if (aMsg.mLayer >= kLayerCount) {
    return "bad layer";
  }
  if (!aMsg.mRingSize || aMsg.mRingSize > aMaxSlots ||
      aMsg.mIndex >= aMsg.mRingSize) {
    return "bad ring size or slot";
  }
  if (!SizeOk(aMsg.mWidth, aMsg.mHeight)) {
    return "bad size";
  }
  if (!IsSupportedFourcc(aMsg.mFormat)) {
    return "unsupported fourcc";
  }
  const size_t planes = aMsg.mPlanes.Length();
  if (planes < 1 || planes > 4 || aMsg.mFds.Length() != planes) {
    return "bad plane count";
  }
  const uint64_t rowBytes = uint64_t(aMsg.mWidth) * 4;
  for (size_t i = 0; i < planes; ++i) {
    const auto& plane = aMsg.mPlanes[i];
    // A dmabuf's size is where it ends.
    off_t size = lseek(aMsg.mFds[i].get(), 0, SEEK_END);
    if (size <= 0) {
      return "plane fd has no size";
    }
    if (!plane.mStride) {
      return "bad stride";
    }
    // Plane 0 holds the pixels (tiled formats only pad it); later planes
    // are a modifier's metadata, of no fixed size.
    const uint64_t extent =
        i == 0 ? uint64_t(plane.mStride) * aMsg.mHeight : plane.mStride;
    if (i == 0 && plane.mStride < rowBytes) {
      return "bad stride";
    }
    if (uint64_t(plane.mOffset) + extent > uint64_t(size)) {
      return "plane outside its buffer";
    }
  }
  return nullptr;
}

}  // namespace zen::cefhost
