/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "HostTrackers.h"

#include <atomic>
#include <chrono>
#include <map>
#include <random>

#include "HostCommon.h"
#include "TrackerVerdicts.h"
#include "include/base/cef_callback.h"
#include "include/cef_task.h"
#include "include/wrapper/cef_closure_task.h"

namespace dhyana {

namespace {

using Clock = std::chrono::steady_clock;

constexpr int kTimeoutMs = 10000;
constexpr size_t kMaxUrl = 32768;
constexpr size_t kMaxOrigin = 2048;

std::atomic<bool> gCheckNormal{false}, gCheckPrivate{false};
HOST_GLOBAL TrackerVerdicts gVerdicts{std::random_device{}()};
bool gStopped = false;
HOST_GLOBAL std::map<uint32_t, Clock::time_point> gAskedAt;  // for the log

void NoAnswer(uint32_t aRequestId) {
  if (gVerdicts.Fail(aRequestId)) {
    Log(0, "tracker check %u: no answer, blocked", aRequestId);
  }
  gAskedAt.erase(aRequestId);
}

bool StartsWith(const std::string& aText, const char* aStart) {
  return aText.rfind(aStart, 0) == 0;
}

}  // namespace

void SetTrackerPolicy(bool aNormal, bool aPrivate) {
  gCheckNormal = aNormal;
  gCheckPrivate = aPrivate;
  gVerdicts.Forget();
}

bool NeedsTrackerCheck(const TrackerRequest& aRequest) {
  if (!(aRequest.isPrivate ? gCheckPrivate : gCheckNormal)) return false;
  const std::string& url = aRequest.url;
  if (!StartsWith(url, "http:") && !StartsWith(url, "https:") &&
      !StartsWith(url, "ws:") && !StartsWith(url, "wss:")) {
    return false;
  }
  // Only Gecko knows which other hosts are the same site.
  std::string host = HostOfURL(url);
  return host.empty() || host != HostOfURL(aRequest.topOrigin);
}

void CheckTracker(TrackerRequest aRequest, TrackerVerdicts::Then aThen) {
  // It may have been turned off since the request was held.
  if (!NeedsTrackerCheck(aRequest)) {
    aThen({true, nullptr});
    return;
  }
  if (gStopped || aRequest.container >> 24 || aRequest.topOrigin.size() > kMaxOrigin) {
    aThen({});
    return;
  }
  std::string& url = aRequest.url;
  // As Gecko's own channels have them.
  if (StartsWith(url, "ws")) url.replace(0, 2, "http");
  size_t fragment = url.find('#');
  if (fragment != std::string::npos) url.erase(fragment);

  uint32_t value = aRequest.container << DHYANA_TRACKER_CONTAINER_SHIFT;
  if (aRequest.isImageOrMedia) value |= DHYANA_TRACKER_IMAGE_OR_MEDIA;
  if (aRequest.isPrivate) value |= DHYANA_TRACKER_PRIVATE;
  value |= aRequest.kind << DHYANA_TRACKER_KIND_SHIFT;
  if (url.size() > kMaxUrl) {
    url.resize(kMaxUrl);
    value |= DHYANA_TRACKER_URL_CUT;
  }
  std::string text = aRequest.topOrigin + "\n" + url;
  uint32_t id =
      gVerdicts.Check(aRequest.isPrivate, std::to_string(value) + " " + text,
                      std::move(aThen));
  if (!id) return;
  if (!Msg(DHYANA_MSG_CHECK_TRACKER, aRequest.viewId)
           .Struct(DhyanaPrivacy{id, value})
           .Str(text)
           .Send()) {
    gVerdicts.Fail(id);
    return;
  }
  gAskedAt[id] = Clock::now();
  CefPostDelayedTask(TID_UI, base::BindOnce(&NoAnswer, id), kTimeoutMs);
}

void HandleTrackerVerdict(uint32_t aRequestId, uint32_t aValue,
                          const std::string& aText) {
  TrackerVerdict verdict;
  verdict.allow = aValue == 1;
  if (aValue == 2) verdict.standIn = ParseStandIn(aText);
  auto asked = gAskedAt.find(aRequestId);
  if (asked != gAskedAt.end()) {
    Log(1, "tracker check %u: %s after %.3f ms", aRequestId,
        verdict.allow     ? "allowed"
        : verdict.standIn ? "replaced"
                          : "blocked",
        std::chrono::duration<double, std::milli>(Clock::now() - asked->second)
            .count());
    gAskedAt.erase(asked);
  }
  gVerdicts.Answer(aRequestId, verdict);
}

void StopTrackerChecks() {
  gStopped = true;
  gVerdicts.FailAll();
}

void ForgetPrivateTrackers() { gVerdicts.ForgetPrivate(); }

}  // namespace dhyana
