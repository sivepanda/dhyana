/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "CefDmabuf.h"

#include <unistd.h>

#include "mozilla/Atomics.h"
#include "mozilla/Logging.h"
#include "mozilla/gfx/FileHandleWrapper.h"
#include "mozilla/layers/DMABUFSurfaceImage.h"
#include "mozilla/layers/LayersSurfaces.h"
#include "mozilla/gfx/gfxVars.h"
#include "mozilla/widget/DMABufSurface.h"

using mozilla::MutexAutoLock;
using mozilla::UniqueFileHandle;
using mozilla::gfx::FileHandleWrapper;

static mozilla::LazyLogModule gDmabufLog("ZenCefHost");
#define DMABUF_LOG(...) \
  MOZ_LOG(gDmabufLog, mozilla::LogLevel::Info, (__VA_ARGS__))

// DRM_FORMAT_MOD_INVALID
static constexpr uint64_t kModInvalid = 0x00ffffffffffffffULL;

namespace zen {

CefDmabufRing::CefDmabufRing(uint32_t aGeneration, uint32_t aRingSize,
                             uint32_t aWidth, uint32_t aHeight,
                             uint32_t aFourcc, uint64_t aModifier)
    : mGeneration(aGeneration),
      mRingSize(std::min(aRingSize, kMaxSlots)),
      mWidth(aWidth),
      mHeight(aHeight),
      mFourcc(aFourcc),
      mModifier(aModifier) {}

CefDmabufRing::~CefDmabufRing() = default;

/* static */
bool CefDmabufRing::CanImport() {
  // Set by gfxPlatformGtk when the dmabuf feature is on (hardware
  // rendering with a working GBM device).
  return mozilla::gfx::gfxVars::UseDMABuf();
}

bool CefDmabufRing::SetSlot(uint32_t aSlot, nsTArray<UniqueFileHandle>&& aFds,
                            const nsTArray<cefhost::DmabufPlane>& aPlanes) {
  if (aSlot >= mRingSize || aFds.IsEmpty() ||
      aFds.Length() != aPlanes.Length()) {
    return false;
  }
  MutexAutoLock lock(mLock);
  Slot& slot = mSlots[aSlot];
  slot.mFds.Clear();
  for (auto& fd : aFds) {
    slot.mFds.AppendElement(
        mozilla::WrapNotNull(RefPtr{new FileHandleWrapper(std::move(fd))}));
  }
  slot.mPlanes = aPlanes.Clone();
  slot.mSurface = nullptr;
  slot.mFailed = false;
  return true;
}

bool CefDmabufRing::HasSlot(uint32_t aSlot) {
  MutexAutoLock lock(mLock);
  return aSlot < mRingSize && !mSlots[aSlot].mFds.IsEmpty();
}

already_AddRefed<mozilla::layers::Image> CefDmabufRing::ImageFor(
    uint32_t aSlot, UniqueFileHandle aFence) {
  MOZ_ASSERT(NS_IsMainThread());
  RefPtr<DMABufSurface> surface;
  {
    MutexAutoLock lock(mLock);
    if (aSlot >= mRingSize || mSlots[aSlot].mFds.IsEmpty()) {
      return nullptr;
    }
    Slot& slot = mSlots[aSlot];
    if (slot.mFailed) {
      return nullptr;
    }
    if (!slot.mSurface) {
      using namespace mozilla::layers;
      // Unique per buffer, and apart from Gecko's own (which count up from
      // the pid): the compositor caches buffers by uid.
      static mozilla::Atomic<uint32_t> sUid(0x70000000);
      nsTArray<uint32_t> strides, offsets;
      for (const auto& p : slot.mPlanes) {
        strides.AppendElement(p.mStride);
        offsets.AppendElement(p.mOffset);
      }
      uint32_t flags = DMABUF_TEXTURE | DMABUF_ALPHA;
      if (mModifier != kModInvalid) {
        flags |= DMABUF_USE_MODIFIERS;
      }
      SurfaceDescriptorDMABuf desc(
          /* bufferType */ BufferSurface::SURFACE_RGBA, mFourcc,
          /* modifier */ nsTArray<uint64_t>{mModifier}, flags,
          slot.mFds.Clone(), nsTArray<uint32_t>{mWidth},
          nsTArray<uint32_t>{mHeight}, nsTArray<uint32_t>{mWidth},
          nsTArray<uint32_t>{mHeight}, nsTArray<uint32_t>{0},
          std::move(strides), std::move(offsets),
          mozilla::gfx::YUVColorSpace::Identity, mozilla::gfx::ColorRange::FULL,
          mozilla::gfx::ColorSpace2::SRGB,
          mozilla::gfx::TransferFunction::SRGB, /* chromaLocation */ 0,
          /* fence */
          nsTArray<mozilla::NotNull<RefPtr<FileHandleWrapper>>>(), ++sUid,
          uint32_t(getpid()),
          /* refCount */ nsTArray<mozilla::ipc::FileDescriptor>(),
          /* semaphoreFd */ nullptr, /* semaphoreFdIsSyncFd */ false,
          mozilla::gfx::HDRMetadata());
      slot.mSurface = DMABufSurface::CreateDMABufSurface(desc);
      if (!slot.mSurface) {
        DMABUF_LOG("can't import dmabuf slot %u (%ux%u, fourcc %08x, "
                   "modifier %016llx)",
                   aSlot, mWidth, mHeight, mFourcc,
                   (unsigned long long)mModifier);
        slot.mFailed = true;
        return nullptr;
      }
      // Counts every user of the buffer, in any process.
      slot.mSurface->GlobalRefCountCreate();
    }
    surface = slot.mSurface;
  }
  if (aFence) {
    // This frame's instance of the slot, carrying the fence: same buffer,
    // uid and shared ref count (so IsReleased still sees every user, and
    // the compositor still matches its cached wl_buffer).
    mozilla::layers::SurfaceDescriptor sd;
    if (surface->Serialize(sd) &&
        sd.type() == mozilla::layers::SurfaceDescriptor::TSurfaceDescriptorDMABuf) {
      auto& desc = sd.get_SurfaceDescriptorDMABuf();
      UniqueFileHandle forGL(dup(aFence.get()));
      desc.fence() = nsTArray<mozilla::NotNull<RefPtr<FileHandleWrapper>>>{
          mozilla::WrapNotNull(
              RefPtr{new FileHandleWrapper(std::move(aFence))})};
      if (forGL) {
        desc.semaphoreFd() = new FileHandleWrapper(std::move(forGL));
        desc.semaphoreFdIsSyncFd() = true;
      }
      if (RefPtr<DMABufSurface> withFence =
              DMABufSurface::CreateDMABufSurface(sd)) {
        surface = std::move(withFence);
      }
    }
  }
  RefPtr<mozilla::layers::Image> image =
      new mozilla::layers::DMABUFSurfaceImage(surface);
  return image.forget();
}

bool CefDmabufRing::IsReleased(uint32_t aSlot) {
  MOZ_ASSERT(NS_IsMainThread());
  MutexAutoLock lock(mLock);
  if (aSlot >= mRingSize || !mSlots[aSlot].mSurface) {
    return true;
  }
  return !mSlots[aSlot].mSurface->IsGlobalRefSet();
}

void CefDmabufRing::KeepOnly(int32_t aSlot) {
  MOZ_ASSERT(NS_IsMainThread());
  MutexAutoLock lock(mLock);
  for (uint32_t i = 0; i < mRingSize; ++i) {
    if (int32_t(i) != aSlot) {
      mSlots[i].mFds.Clear();
      mSlots[i].mPlanes.Clear();
      mSlots[i].mSurface = nullptr;
    }
  }
}

}  // namespace zen
