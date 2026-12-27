/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "CefHost.h"

#include "CefFrameChecks.h"

#include <signal.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <unistd.h>

#include <string>
#include <vector>

#include "CefBackend.h"
#include "base/process_util.h"
#include "chrome/common/process_watcher.h"
#include "mozilla/Logging.h"
#include "mozilla/Preferences.h"
#include "mozilla/TimeStamp.h"
#include "mozilla/gfx/2D.h"
#include "mozilla/intl/LocaleService.h"
#include "mozilla/layers/SourceSurfaceSharedData.h"
#include "nsPrintfCString.h"
#include "mozilla/zen/ZenCefRuntime.h"
#include "nsIXULAppInfo.h"
#include "nsServiceManagerUtils.h"
#include "nsThreadUtils.h"

namespace zen {

using mozilla::Maybe;
using mozilla::MutexAutoLock;
using mozilla::Nothing;
using mozilla::Preferences;
using mozilla::Some;
using mozilla::UniqueFileHandle;
using mozilla::UniquePtr;
using mozilla::gfx::IntPoint;
using mozilla::gfx::IntRect;
using mozilla::gfx::IntSize;
using mozilla::gfx::SourceSurfaceSharedData;
using mozilla::gfx::SurfaceFormat;
using Kind = cefhost::InMessage::Kind;

static mozilla::LazyLogModule gHostLog("ZenCefHost");
#define HOST_LOG(...) MOZ_LOG(gHostLog, mozilla::LogLevel::Info, (__VA_ARGS__))

// The fd number the host finds its socket on (--ipc-fd).
static constexpr int kChildIpcFd = 3;

CefHost::ShmMapping::~ShmMapping() {
  if (mAddr) {
    munmap(mAddr, mLength);
  }
}

CefHost::CefHost(CefBackend* aOwner, int32_t aPid)
    : mOwner(aOwner), mPid(aPid) {}

CefHost::~CefHost() { MOZ_ASSERT(mTornDown || !mChannel); }

already_AddRefed<CefHost> CefHost::Launch(CefBackend* aOwner,
                                          const nsACString& aRootCache,
                                          const nsACString& aPrivacyPolicy,
                                          nsresult* aRv) {
  MOZ_ASSERT(NS_IsMainThread());
  *aRv = NS_ERROR_NOT_AVAILABLE;
  nsAutoCString hostPath;
  if (NS_FAILED(mozilla::zen::ZenCefRuntime::GetHostPath(hostPath))) {
    return nullptr;
  }

  int sv[2];
  if (socketpair(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC, 0, sv) < 0) {
    *aRv = NS_ERROR_FAILURE;
    return nullptr;
  }
  UniqueFileHandle ours(sv[0]);
  UniqueFileHandle theirs(sv[1]);

  nsAutoCString locale;
  mozilla::intl::LocaleService::GetInstance()->GetAppLocaleAsBCP47(locale);

  std::vector<std::string> argv;
  argv.emplace_back(hostPath.get());
  argv.push_back(std::string("--ipc-fd=") + std::to_string(kChildIpcFd));
  argv.push_back(std::string("--root-cache=") +
                 PromiseFlatCString(aRootCache).get());
  argv.push_back(std::string("--ozone=") +
                 mozilla::zen::ZenCefRuntime::OzonePlatform());
  nsAutoCString renderNode;
  mozilla::zen::ZenCefRuntime::GetRenderNode(renderNode);
  if (!renderNode.IsEmpty()) {
    argv.push_back(std::string("--render-node=") + renderNode.get());
    if (mozilla::zen::ZenCefRuntime::UseHardwareVideo()) {
      argv.push_back("--hardware-video=1");
    }
  }
  if (!locale.IsEmpty()) {
    argv.push_back(std::string("--locale=") + locale.get());
  }

  base::LaunchOptions options;
  options.fds_to_remap.push_back({theirs.get(), kChildIpcFd});
  base::ProcessHandle pid = 0;
  if (base::LaunchApp(argv, std::move(options), &pid).isErr() || pid <= 0) {
    HOST_LOG("could not start %s", hostPath.get());
    return nullptr;
  }
  theirs.reset();
  HOST_LOG("started %s, pid %d", hostPath.get(), int(pid));

  RefPtr<CefHost> host = new CefHost(aOwner, pid);
  host->mChannel = CefHostChannel::Open(std::move(ours), host);
  if (!host->mChannel) {
    kill(pid, SIGKILL);
    ProcessWatcher::EnsureProcessTerminated(pid, true);
    *aRv = NS_ERROR_FAILURE;
    return nullptr;
  }

  nsAutoCString appVersion;
  if (nsCOMPtr<nsIXULAppInfo> info =
          do_GetService("@mozilla.org/xre/app-info;1")) {
    info->GetVersion(appVersion);
  }
  host->Send(cefhost::Hello(uint32_t(getpid()), appVersion, true,
      Preferences::GetBool("zen.engines.blink.widevine.enabled", false)));
  host->Send(cefhost::Privacy(cefhost::kPrivacyPolicy, 0, 0, aPrivacyPolicy));
  *aRv = NS_OK;
  return host.forget();
}

already_AddRefed<CefHost> CefHost::ConnectForTesting(CefBackend* aOwner,
                                                     UniqueFileHandle aSocket) {
  RefPtr<CefHost> host = new CefHost(aOwner, 0);
  host->mChannel = CefHostChannel::Open(std::move(aSocket), host);
  if (!host->mChannel) {
    return nullptr;
  }
  host->Send(cefhost::Hello(uint32_t(getpid()), "test"_ns));
  return host.forget();
}

void CefHost::Send(cefhost::OutMessage&& aMessage) {
  if (mChannel) {
    mChannel->Send(std::move(aMessage.mData), aMessage.mCoalesceKey);
  }
}

void CefHost::Teardown() {
  MOZ_ASSERT(NS_IsMainThread());
  if (mTornDown) {
    return;
  }
  mTornDown = true;
  mOwner = nullptr;
  if (mChannel) {
    mChannel->Close();
  }
  if (mPid > 0) {
    // Reaps it; SIGKILL if it is still there after 2 s.
    ProcessWatcher::EnsureProcessTerminated(mPid, true);
  }
  MutexAutoLock lock(mFrameLock);
  mShm.Clear();
  mPending.Clear();
  mDmabuf.Clear();
}

void CefHost::Shutdown() {
  MOZ_ASSERT(NS_IsMainThread());
  if (mTornDown) {
    return;
  }
  HOST_LOG("shutting down host %d", int(mPid));
  // Queued before the EOF that Close() causes, so the host reads it first.
  Send(cefhost::Shutdown());
  Teardown();
}

void CefHost::Kill() {
  if (mPid > 0 && !mTornDown) {
    kill(mPid, SIGKILL);
  }
}

void CefHost::ForgetView(uint32_t aViewId) {
  MutexAutoLock lock(mFrameLock);
  for (uint32_t layer = 0; layer < cefhost::kLayerCount; ++layer) {
    mShm.Remove(ShmKey(aViewId, layer));
    mDmabuf.Remove(ShmKey(aViewId, layer));
  }
  mPending.Remove(aViewId);
}

void CefHost::TrimHiddenView(uint32_t aViewId) {
  MutexAutoLock lock(mFrameLock);
  PendingFrames* pending = mPending.Get(aViewId);
  // Not picture-in-picture or the media artwork: those outlive hiding.
  for (uint32_t layer : {cefhost::kLayerMain, cefhost::kLayerPopup}) {
    // Frames of these generations that are still on their way are acked and
    // dropped from now on. The mapping and its surfaces go with the last
    // reference; the frame shown holds its own surface or buffer.
    mShm.Remove(ShmKey(aViewId, layer));
    RefPtr<CefDmabufRing> ring;
    mDmabuf.Remove(ShmKey(aViewId, layer), &ring);
    if (!ring) {
      continue;
    }
    const Maybe<CefFrame>* waiting =
        pending ? &pending->mLayers[layer] : nullptr;
    ring->KeepOnly(waiting && *waiting && (*waiting)->mDmabuf == ring
                       ? (*waiting)->mDmabufSlot
                       : -1);
  }
}

Maybe<CefFrame> CefHost::TakeFrame(uint32_t aViewId, uint32_t aLayer) {
  MutexAutoLock lock(mFrameLock);
  PendingFrames* entry = mPending.Get(aViewId);
  if (!entry || aLayer >= cefhost::kLayerCount) {
    return Nothing();
  }
  Maybe<CefFrame> frame = entry->mLayers[aLayer].take();
  RefPtr<ShmMapping> map = std::move(entry->mMaps[aLayer]);
  if (frame && map && frame->mRingIndex >= 0) {
    // On screen from now on: the I/O thread leaves it alone.
    Ring& ring = map->mRing;
    ring.mFront = frame->mRingIndex;
    ring.mShownAt[ring.mFront] = ++ring.mShows;
  }
  return frame;
}

// I/O thread
// ----------

void CefHost::OnChannelMessage(const uint8_t* aData, size_t aLength,
                               nsTArray<UniqueFileHandle>&& aFds) {
  auto msg = std::make_unique<cefhost::InMessage>();
  if (!cefhost::Decode(aData, aLength, std::move(aFds), *msg)) {
    HOST_LOG("malformed message from host %d; dropping it", int(mPid));
    // A host we can't understand is as good as dead.
    Kill();
    msg->mKind = Kind::Unknown;
    return;
  }
  switch (msg->mKind) {
    case Kind::Unknown:
      return;
    case Kind::FrameShmSetup:
      HandleShmSetup(*msg);
      return;
    case Kind::FrameShm:
      HandleShm(*msg);
      return;
    case Kind::FrameDmabufSetup:
      HandleDmabufSetup(*msg);
      return;
    case Kind::FrameDmabuf:
      HandleDmabuf(*msg);
      return;
    default:
      break;
  }
  RefPtr<CefHost> self = this;
  NS_DispatchToMainThread(NS_NewRunnableFunction(
      "CefHost::Deliver", [self, msg = std::move(msg)]() mutable {
        self->Deliver(std::move(msg));
      }));
}

void CefHost::HandleShmSetup(cefhost::InMessage& aMsg) {
  if (const char* why = cefhost::CheckShmSetup(aMsg, aMsg.mFds[0].get())) {
    HOST_LOG("bad shm setup for view %u: %s", aMsg.mViewId, why);
    return;
  }
  RefPtr<ShmMapping> map = new ShmMapping();
  map->mLength = size_t(aMsg.mHalfSize * 2);
  void* addr = mmap(nullptr, map->mLength, PROT_READ, MAP_SHARED,
                    aMsg.mFds[0].get(), 0);
  if (addr == MAP_FAILED) {
    HOST_LOG("mmap of view %u's frames failed", aMsg.mViewId);
    return;
  }
  map->mAddr = static_cast<uint8_t*>(addr);
  map->mGeneration = aMsg.mGeneration;
  map->mWidth = aMsg.mWidth;
  map->mHeight = aMsg.mHeight;
  map->mStride = aMsg.mStride;
  map->mHalfSize = aMsg.mHalfSize;
  MutexAutoLock lock(mFrameLock);
  mShm.InsertOrUpdate(ShmKey(aMsg.mViewId, aMsg.mLayer), std::move(map));
}

/** The old path, kept for comparing: a new surface and a full copy per
 * frame. DHYANA_CEF_NO_SURFACE_POOL=1. */
static bool UseSurfacePool() {
  static const bool sPool = !getenv("DHYANA_CEF_NO_SURFACE_POOL");
  return sPool;
}

static void CopyRect(uint8_t* aDst, int32_t aDstStride, const uint8_t* aSrc,
                     uint32_t aSrcStride, const IntRect& aRect) {
  const size_t rowBytes = size_t(aRect.width) * 4;
  const size_t xOffset = size_t(aRect.x) * 4;
  if (aRect.x == 0 && uint32_t(aDstStride) == aSrcStride &&
      rowBytes == size_t(aDstStride)) {
    memcpy(aDst + size_t(aRect.y) * aDstStride,
           aSrc + size_t(aRect.y) * aSrcStride, rowBytes * aRect.height);
    return;
  }
  for (int32_t y = aRect.y; y < aRect.YMost(); ++y) {
    memcpy(aDst + size_t(y) * aDstStride + xOffset,
           aSrc + size_t(y) * aSrcStride + xOffset, rowBytes);
  }
}

void CefHost::HandleShm(cefhost::InMessage& aMsg) {
  const mozilla::TimeStamp received = mozilla::TimeStamp::Now();
  RefPtr<ShmMapping> map;
  Maybe<CefFrame> replaced;  // a pending frame this one replaces
  int32_t index = -1;
  mozilla::gfx::IntRegion damage;
  RefPtr<SourceSurfaceSharedData> surface;
  const bool pool = UseSurfacePool();
  {
    MutexAutoLock lock(mFrameLock);
    map = mShm.Get(ShmKey(aMsg.mViewId, aMsg.mLayer));
    if (map && (map->mGeneration != aMsg.mGeneration || aMsg.mIndex >= 2)) {
      map = nullptr;
    }
    if (map && pool) {
      const IntRect bounds(0, 0, int32_t(map->mWidth), int32_t(map->mHeight));
      mozilla::gfx::IntRegion frameDamage;
      for (const auto& r : aMsg.mDirty) {
        frameDamage.OrWith(IntRect(r.x, r.y, r.width, r.height));
      }
      frameDamage.AndWith(bounds);
      if (aMsg.mDirty.IsEmpty()) {
        frameDamage = bounds;  // no rects: assume all of it changed
      }
      Ring& ring = map->mRing;
      for (auto& d : ring.mDamage) {
        d.OrWith(frameDamage);
      }
      // Take back a pending frame of this mapping and write into it again:
      // it isn't on screen yet.
      PendingFrames& pending = *mPending.GetOrInsertNew(aMsg.mViewId);
      if (pending.mLayers[aMsg.mLayer] &&
          pending.mMaps[aMsg.mLayer] == map &&
          pending.mLayers[aMsg.mLayer]->mRingIndex >= 0) {
        replaced = pending.mLayers[aMsg.mLayer].take();
        index = replaced->mRingIndex;
      } else {
        for (int32_t i = 0; i < int32_t(kRingSize); ++i) {
          if (i != ring.mFront &&
              (index < 0 || ring.mShownAt[i] < ring.mShownAt[index])) {
            index = i;
          }
        }
      }
      surface = ring.mSurfaces[index];
      damage = std::move(ring.mDamage[index]);
      ring.mDamage[index].SetEmpty();
      if (!surface) {
        damage = bounds;
      }
    }
  }

  double copyMs = 0;
  if (map) {
    const IntSize size(int32_t(map->mWidth), int32_t(map->mHeight));
    const int32_t stride = int32_t(map->mWidth * 4);
    bool fresh = false;
    if (!surface) {
      surface = new SourceSurfaceSharedData();
      // Shared with the compositor lazily, when first drawn (main thread).
      if (!surface->Init(size, stride, SurfaceFormat::B8G8R8A8,
                         /* aShare */ false)) {
        surface = nullptr;
      }
      fresh = true;
    }
    if (surface) {
      const uint8_t* src = map->mAddr + aMsg.mIndex * map->mHalfSize;
      uint8_t* dst = surface->GetData();
      if (pool) {
        for (auto iter = damage.RectIter(); !iter.Done(); iter.Next()) {
          CopyRect(dst, stride, src, map->mStride, iter.Get());
        }
        if (!fresh) {
          // WebRender uploads only this much of a surface it already has.
          surface->Invalidate(damage.GetBounds());
        }
        static const bool sVerify = !!getenv("DHYANA_CEF_VERIFY_POOL");
        if (sVerify) {
          // Test aid: the surface must now equal the whole frame.
          uint32_t badRows = 0;
          for (uint32_t y = 0; y < map->mHeight; ++y) {
            if (memcmp(dst + size_t(y) * stride, src + size_t(y) * map->mStride,
                       size_t(stride))) {
              ++badRows;
            }
          }
          if (badRows) {
            HOST_LOG("view %u: pooled surface %d differs from the frame in "
                     "%u rows",
                     aMsg.mViewId, index, badRows);
          }
        }
      } else {
        CopyRect(dst, stride, src, map->mStride, IntRect(IntPoint(), size));
        surface->Finalize();
      }
      copyMs = (mozilla::TimeStamp::Now() - received).ToMilliseconds();
      MOZ_LOG(gHostLog, mozilla::LogLevel::Debug,
              ("view %u: copied %s of a %ux%u frame in %.2f ms", aMsg.mViewId,
               pool ? nsPrintfCString("%ux%u", damage.GetBounds().width,
                                      damage.GetBounds().height)
                          .get()
                    : "all",
               map->mWidth, map->mHeight, copyMs));
    }
  }
  // The half is free again either way (an old generation's ack is ignored).
  Send(cefhost::FrameAck(aMsg.mViewId, aMsg.mLayer, aMsg.mGeneration,
                         aMsg.mIndex));

  bool schedule = false;
  {
    MutexAutoLock lock(mFrameLock);
    if (surface && pool && map) {
      map->mRing.mSurfaces[index] = surface;
    } else if (index >= 0 && map) {
      // Couldn't write it: it still owes all of this damage.
      map->mRing.mDamage[index].OrWith(damage);
    }
    if (!surface) {
      return;
    }
    PendingFrames& pending = *mPending.GetOrInsertNew(aMsg.mViewId);
    Maybe<CefFrame>& slot = pending.mLayers[aMsg.mLayer];
    if (slot && slot->mDmabuf) {
      DropDmabufFrame(aMsg.mViewId, aMsg.mLayer, *slot);
      slot.reset();
    }
    if (!slot && replaced) {
      slot = std::move(replaced);
    }
    if (slot) {
      // An undelivered frame is replaced. Its damage still has to be
      // repainted, so keep it.
      slot->mDirty.AppendElements(aMsg.mDirty);
      slot->mSurface = surface;
      slot->mRingIndex = pool ? index : -1;
      slot->mReceived = received;
      slot->mCopyMs = copyMs;
      slot->mSuperseded++;
    } else {
      slot.emplace(CefFrame{surface, pool ? index : -1,
                            std::move(aMsg.mDirty), nullptr, -1,
                            mozilla::UniqueFileHandle(), received, copyMs});
    }
    pending.mMaps[aMsg.mLayer] = map;
    schedule = !pending.mScheduled;
    pending.mScheduled = true;
  }
  if (schedule) {
    RefPtr<CefHost> self = this;
    uint32_t viewId = aMsg.mViewId;
    NS_DispatchToMainThread(NS_NewRunnableFunction(
        "CefHost::DeliverFrames",
        [self, viewId] { self->DeliverFrames(viewId); }));
  }
}

void CefHost::HandleDmabufSetup(cefhost::InMessage& aMsg) {
  if (const char* why =
          cefhost::CheckDmabufSetup(aMsg, CefDmabufRing::kMaxSlots)) {
    HOST_LOG("bad dmabuf setup for view %u: %s", aMsg.mViewId, why);
    return;
  }
  MutexAutoLock lock(mFrameLock);
  const uint64_t key = ShmKey(aMsg.mViewId, aMsg.mLayer);
  RefPtr<CefDmabufRing> ring = mDmabuf.Get(key);
  if (ring && ring->Generation() == aMsg.mGeneration &&
      !ring->Matches(aMsg.mRingSize, aMsg.mWidth, aMsg.mHeight,
                     aMsg.mFormat, aMsg.mModifier)) {
    // All slots of a generation share one size and format.
    HOST_LOG("dmabuf slot %u of view %u doesn't match its ring", aMsg.mIndex,
             aMsg.mViewId);
    return;
  }
  if (!ring || ring->Generation() != aMsg.mGeneration) {
    ring = new CefDmabufRing(aMsg.mGeneration, aMsg.mRingSize, aMsg.mWidth,
                             aMsg.mHeight, aMsg.mFormat, aMsg.mModifier);
    mDmabuf.InsertOrUpdate(key, ring);
  }
  if (!ring->SetSlot(aMsg.mIndex, std::move(aMsg.mFds), aMsg.mPlanes)) {
    HOST_LOG("bad dmabuf slot %u for view %u", aMsg.mIndex, aMsg.mViewId);
  }
}

void CefHost::DropDmabufFrame(uint32_t aViewId, uint32_t aLayer,
                              const CefFrame& aFrame) {
  Send(cefhost::FrameAck(aViewId, aLayer, aFrame.mDmabuf->Generation(),
                         uint32_t(aFrame.mDmabufSlot)));
}

void CefHost::HandleDmabuf(cefhost::InMessage& aMsg) {
  const mozilla::TimeStamp received = mozilla::TimeStamp::Now();
  bool schedule = false;
  {
    MutexAutoLock lock(mFrameLock);
    RefPtr<CefDmabufRing> ring;
    if (aMsg.mLayer < cefhost::kLayerCount) {
      ring = mDmabuf.Get(ShmKey(aMsg.mViewId, aMsg.mLayer));
    }
    if (!ring || ring->Generation() != aMsg.mGeneration ||
        !ring->HasSlot(aMsg.mIndex)) {
      // Nothing to show it with: give the slot straight back.
      Send(cefhost::FrameAck(aMsg.mViewId, aMsg.mLayer, aMsg.mGeneration,
                             aMsg.mIndex));
      return;
    }
    PendingFrames& pending = *mPending.GetOrInsertNew(aMsg.mViewId);
    Maybe<CefFrame>& slot = pending.mLayers[aMsg.mLayer];
    uint32_t superseded = 0;
    nsTArray<cefhost::Rect> dirty;
    if (slot) {
      // Never shown: a replaced dmabuf slot goes back to the host now.
      if (slot->mDmabuf) {
        DropDmabufFrame(aMsg.mViewId, aMsg.mLayer, *slot);
      }
      superseded = slot->mSuperseded + 1;
      dirty = std::move(slot->mDirty);
    }
    dirty.AppendElements(aMsg.mDirty);
    slot.reset();
    mozilla::UniqueFileHandle fence;
    if (!aMsg.mFds.IsEmpty()) {
      fence = std::move(aMsg.mFds[0]);
    }
    slot.emplace(CefFrame{nullptr, -1, std::move(dirty), ring,
                          int32_t(aMsg.mIndex), std::move(fence), received, 0,
                          superseded});
    pending.mMaps[aMsg.mLayer] = nullptr;
    schedule = !pending.mScheduled;
    pending.mScheduled = true;
  }
  if (schedule) {
    RefPtr<CefHost> self = this;
    uint32_t viewId = aMsg.mViewId;
    NS_DispatchToMainThread(NS_NewRunnableFunction(
        "CefHost::DeliverFrames",
        [self, viewId] { self->DeliverFrames(viewId); }));
  }
}

void CefHost::OnChannelClosed() {
  HOST_LOG("host %d: connection closed", int(mPid));
  RefPtr<CefHost> self = this;
  NS_DispatchToMainThread(NS_NewRunnableFunction(
      "CefHost::DeliverDeath", [self] { self->DeliverDeath(); }));
}

// Main thread
// -----------

void CefHost::Deliver(UniquePtr<cefhost::InMessage> aMsg) {
  if (mOwner) {
    mOwner->OnHostMessage(this, *aMsg);
  }
}

void CefHost::DeliverFrames(uint32_t aViewId) {
  {
    MutexAutoLock lock(mFrameLock);
    if (PendingFrames* entry = mPending.Get(aViewId)) {
      entry->mScheduled = false;
    }
  }
  if (mOwner) {
    mOwner->OnHostFrames(this, aViewId);
  }
}

void CefHost::DeliverDeath() {
  RefPtr<CefBackend> owner = mOwner;
  Teardown();
  if (owner) {
    owner->OnHostGone(this);
  }
}

}  // namespace zen
