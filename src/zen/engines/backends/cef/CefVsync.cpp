/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "CefVsync.h"

#include "CefHost.h"
#include "CefHostMessages.h"
#include "gfxPlatform.h"

using mozilla::MutexAutoLock;

namespace zen {

void CefVsync::SetHost(CefHost* aHost) {
  MOZ_ASSERT(NS_IsMainThread());
  {
    MutexAutoLock lock(mLock);
    mHost = aHost;
  }
  UpdateRegistration();
}

void CefVsync::SetView(uint32_t aViewId, bool aWants) {
  MOZ_ASSERT(NS_IsMainThread());
  {
    MutexAutoLock lock(mLock);
    if (aWants) {
      if (!mViews.Contains(aViewId)) {
        mViews.AppendElement(aViewId);
      }
    } else {
      mViews.RemoveElement(aViewId);
    }
  }
  UpdateRegistration();
}

void CefVsync::Shutdown() {
  MOZ_ASSERT(NS_IsMainThread());
  {
    MutexAutoLock lock(mLock);
    mHost = nullptr;
    mViews.Clear();
  }
  UpdateRegistration();
}

void CefVsync::UpdateRegistration() {
  bool wanted;
  {
    MutexAutoLock lock(mLock);
    wanted = mHost && !mViews.IsEmpty();
  }
  if (wanted && !mDispatcher) {
    if (gfxPlatform::Initialized()) {
      mDispatcher = gfxPlatform::GetPlatform()->GetGlobalVsyncDispatcher();
    }
    if (mDispatcher) {
      mDispatcher->AddVsyncObserver(this);
    }
  } else if (!wanted && mDispatcher) {
    mDispatcher->RemoveVsyncObserver(this);
    mDispatcher = nullptr;
  }
}

void CefVsync::NotifyVsync(const mozilla::VsyncEvent& aVsync) {
  ++mVsyncs;
  MutexAutoLock lock(mLock);
  if (!mHost) {
    return;
  }
  for (uint32_t id : mViews) {
    mHost->Send(cefhost::BeginFrame(id));
  }
}

}  // namespace zen
