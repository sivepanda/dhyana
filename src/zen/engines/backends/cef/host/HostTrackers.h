/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef dhyana_HostTrackers_h
#define dhyana_HostTrackers_h

#include <stdint.h>

#include <functional>
#include <memory>
#include <string>

#include "TrackerVerdicts.h"
#include "include/cef_callback.h"
#include "include/internal/cef_types.h"  // CEF_HAS_REQUEST_CHECKS

namespace dhyana {

// Asks Gecko about third-party requests (HOST_PROTOCOL.md, Trackers). Whether
// one is a tracker is always Gecko's decision; no answer blocks it.

#ifdef CEF_HAS_REQUEST_CHECKS  // our cef-request-checks.diff
inline constexpr bool kTrackerChecksSupported = true;
#else
inline constexpr bool kTrackerChecksSupported = false;
#endif

// The only way to hold a CefCallback of a request. CEF lets a request go on
// when its callback is dropped, so this cancels it then, whatever the reason:
// a task that never runs, a view or a host that is closing.
class HeldRequest {
 public:
  explicit HeldRequest(CefRefPtr<CefCallback> aCallback)
      : mCallback(aCallback) {}
  ~HeldRequest() { Finish(false); }
  HeldRequest(const HeldRequest&) = delete;
  HeldRequest& operator=(const HeldRequest&) = delete;

  void Finish(bool aAllow) {
    CefRefPtr<CefCallback> callback = std::move(mCallback);
    if (!callback) return;
    if (aAllow) {
      callback->Continue();
    } else {
      callback->Cancel();
    }
  }

 private:
  CefRefPtr<CefCallback> mCallback;
};
using HeldRequestPtr = std::shared_ptr<HeldRequest>;

struct TrackerRequest {
  uint32_t viewId = 0;  // 0: a worker
  uint32_t container = 0;
  bool isPrivate = false;
  bool isImageOrMedia = false;
  uint32_t kind = 0;  // DHYANA_TRACKER_KIND_*
  // Of a page that is loading: the redirecting URL or the referrer, and whether
  // the page before it asked.
  std::string source;
  bool fromPage = false;
  std::string topOrigin;  // empty: unknown
  std::string url;
};

// The policy changed: which windows are checked. Forgets every answer.
void SetTrackerPolicy(bool aNormal, bool aPrivate);

// Whether a request must go to CheckTracker. Any thread.
bool NeedsTrackerCheck(const TrackerRequest& aRequest);

// Calls aThen with the answer, now or later. UI thread.
void CheckTracker(TrackerRequest aRequest, TrackerVerdicts::Then aThen);

// TRACKER_VERDICT. UI thread.
void HandleTrackerVerdict(uint32_t aRequestId, uint32_t aValue,
                          const std::string& aText);

// The host is stopping: blocks what waits, and everything after it.
void StopTrackerChecks();

// The last private view of a container closed. UI thread.
void ForgetPrivateTrackers();

}  // namespace dhyana

#endif
