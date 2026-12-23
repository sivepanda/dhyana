/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "CefHost.h"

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
#include "mozilla/TimeStamp.h"
#include "mozilla/gfx/2D.h"
#include "mozilla/intl/LocaleService.h"
#include "mozilla/layers/SourceSurfaceSharedData.h"
#include "mozilla/zen/ZenCefRuntime.h"
#include "nsIXULAppInfo.h"
#include "nsServiceManagerUtils.h"
#include "nsThreadUtils.h"

namespace zen {

using mozilla::Maybe;
using mozilla::MutexAutoLock;
using mozilla::Nothing;
using mozilla::Some;
using mozilla::UniqueFileHandle;
using mozilla::UniquePtr;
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
  host->Send(cefhost::Hello(uint32_t(getpid()), appVersion));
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
  }
  mPending.Remove(aViewId);
}

Maybe<CefFrame> CefHost::TakeFrame(uint32_t aViewId, uint32_t aLayer) {
  MutexAutoLock lock(mFrameLock);
  auto entry = mPending.Lookup(aViewId);
  if (!entry || aLayer >= cefhost::kLayerCount) {
    return Nothing();
  }
  return entry->mLayers[aLayer].take();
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
      // M2 is not implemented, and Gecko never asks for it (wantsShared=0).
      return;
    case Kind::FrameDmabuf:
      Send(cefhost::FrameAck(msg->mViewId, msg->mLayer, msg->mGeneration,
                             msg->mIndex));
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
  const uint64_t minHalf = uint64_t(aMsg.mStride) * aMsg.mHeight;
  if (!cefhost::IsSupportedShmFormat(aMsg.mFormat) || !aMsg.mWidth ||
      !aMsg.mHeight || aMsg.mStride < aMsg.mWidth * 4 ||
      aMsg.mHalfSize < minHalf || aMsg.mHalfSize > (uint64_t(1) << 31)) {
    HOST_LOG("bad shm setup for view %u", aMsg.mViewId);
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

void CefHost::HandleShm(cefhost::InMessage& aMsg) {
  RefPtr<ShmMapping> map;
  {
    MutexAutoLock lock(mFrameLock);
    map = mShm.Get(ShmKey(aMsg.mViewId, aMsg.mLayer));
  }
  RefPtr<SourceSurfaceSharedData> surface;
  if (map && map->mGeneration == aMsg.mGeneration && aMsg.mIndex < 2) {
    const IntSize size(int32_t(map->mWidth), int32_t(map->mHeight));
    const int32_t stride = int32_t(map->mWidth * 4);
    surface = new SourceSurfaceSharedData();
    // Shared with the compositor lazily, when first drawn (main thread).
    if (surface->Init(size, stride, SurfaceFormat::B8G8R8A8,
                      /* aShare */ false)) {
      mozilla::TimeStamp start = mozilla::TimeStamp::Now();
      const uint8_t* src = map->mAddr + aMsg.mIndex * map->mHalfSize;
      uint8_t* dst = surface->GetData();
      if (uint32_t(stride) == map->mStride) {
        memcpy(dst, src, size_t(stride) * map->mHeight);
      } else {
        for (uint32_t y = 0; y < map->mHeight; ++y) {
          memcpy(dst + size_t(y) * stride, src + size_t(y) * map->mStride,
                 size_t(stride));
        }
      }
      surface->Finalize();
      MOZ_LOG(gHostLog, mozilla::LogLevel::Debug,
              ("view %u: copied a %ux%u frame in %.2f ms", aMsg.mViewId,
               map->mWidth, map->mHeight,
               (mozilla::TimeStamp::Now() - start).ToMilliseconds()));
    } else {
      surface = nullptr;
    }
  }
  // The half is free again either way (an old generation's ack is ignored).
  Send(cefhost::FrameAck(aMsg.mViewId, aMsg.mLayer, aMsg.mGeneration,
                         aMsg.mIndex));
  if (!surface) {
    return;
  }

  bool schedule = false;
  {
    MutexAutoLock lock(mFrameLock);
    PendingFrames& pending = mPending.LookupOrInsert(aMsg.mViewId);
    Maybe<CefFrame>& slot = pending.mLayers[aMsg.mLayer];
    if (slot) {
      // An undelivered frame is replaced. Its damage still has to be
      // repainted, so keep it.
      slot->mDirty.AppendElements(aMsg.mDirty);
      slot->mSurface = surface;
    } else {
      slot.emplace(CefFrame{surface, std::move(aMsg.mDirty)});
    }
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
    if (auto entry = mPending.Lookup(aViewId)) {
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
