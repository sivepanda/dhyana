/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef dhyana_TrackerVerdicts_h
#define dhyana_TrackerVerdicts_h

#include <stddef.h>
#include <stdint.h>

#include <deque>
#include <functional>
#include <map>
#include <memory>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

// Gecko's answers about trackers, without CEF so that the host test can check
// it alone. HostTrackers.cpp uses it. One thread only.

namespace dhyana {

// The host of an absolute URL or origin as Chromium writes them, else "".
inline std::string HostOfURL(const std::string& aUrl) {
  size_t start = aUrl.find("://");
  if (start == std::string::npos) return "";
  start += 3;
  std::string host = aUrl.substr(start, aUrl.find_first_of("/?#", start) - start);
  size_t at = host.rfind('@');
  if (at != std::string::npos) host.erase(0, at + 1);
  size_t port = host.rfind(':');
  if (port != std::string::npos && host.find(']', port) == std::string::npos) {
    host.erase(port);
  }
  return host;
}

// What a blocked request gets instead of an error: one of Firefox's stand-ins.
struct StandIn {
  std::string mimeType;
  bool isBase64 = false;
  std::string body;
  std::string script;  // for the frame's isolated world, or empty
};
using StandInPtr = std::shared_ptr<const StandIn>;

// The string of a TRACKER_VERDICT with value 2. Null if it is malformed.
inline StandInPtr ParseStandIn(const std::string& aText) {
  size_t type = aText.find('\n');
  size_t length = type == std::string::npos ? type : aText.find('\n', type + 1);
  if (length == std::string::npos || length - type < 2 || length - type > 8) {
    return nullptr;
  }
  size_t size = 0;
  for (size_t i = type + 1; i < length; ++i) {
    if (aText[i] < '0' || aText[i] > '9') return nullptr;
    size = size * 10 + size_t(aText[i] - '0');
  }
  if (size > aText.size() - length - 1) return nullptr;
  auto standIn = std::make_shared<StandIn>();
  standIn->mimeType = aText.substr(0, type);
  const std::string base64 = ";base64";
  if (standIn->mimeType.size() > base64.size() &&
      standIn->mimeType.ends_with(base64)) {
    standIn->isBase64 = true;
    standIn->mimeType.resize(standIn->mimeType.size() - base64.size());
  }
  standIn->body = aText.substr(length + 1, size);
  standIn->script = aText.substr(length + 1 + size);
  return standIn;
}

struct TrackerVerdict {
  bool allow = false;
  StandInPtr standIn;  // only if it isn't allowed
};

class TrackerVerdicts {
 public:
  using Then = std::function<void(const TrackerVerdict&)>;

  // aFirstId: hosts start at different ones, so that a late answer to an
  // earlier host's question can't fit one of this host's.
  explicit TrackerVerdicts(uint32_t aFirstId = 0) : mLastId(aFirstId) {}

  // Answers at once from an earlier verdict, or keeps aThen until Settle().
  // Returns the id to ask Gecko with; 0 if there is nothing to ask.
  uint32_t Check(bool aPrivate, const std::string& aKey, Then aThen) {
    std::string key = (aPrivate ? "p" : "n") + aKey;
    auto known = mKnown.find(key);
    if (known != mKnown.end()) {
      aThen(known->second);
      return 0;
    }
    auto asked = mAsked.find(key);
    if (asked != mAsked.end()) {
      mWaiting[asked->second].then.push_back(std::move(aThen));
      return 0;
    }
    if (++mLastId == 0) ++mLastId;
    Question& q = mWaiting[mLastId];
    q.key = key;
    q.then.push_back(std::move(aThen));
    mAsked[key] = mLastId;
    return mLastId;
  }

  // Gecko's answer. Unknown ids (too late, or made up) do nothing.
  bool Answer(uint32_t aId, const TrackerVerdict& aVerdict) {
    return Settle(aId, aVerdict, true);
  }
  // There is no answer: blocks, and asks again next time.
  bool Fail(uint32_t aId) { return Settle(aId, {}, false); }

  void FailAll() {
    while (!mWaiting.empty()) Fail(mWaiting.begin()->first);
  }

  // Settings or lists changed. What is being asked keeps waiting, but its
  // answer may be from before the change and isn't kept.
  void Forget() {
    mKnown.clear();
    mOrder.clear();
    mAsked.clear();
  }

  void ForgetPrivate() {
    std::deque<std::string> rest;
    for (std::string& key : mOrder) {
      if (key[0] == 'p') {
        mKnown.erase(key);
      } else {
        rest.push_back(std::move(key));
      }
    }
    mOrder.swap(rest);
    for (auto it = mAsked.begin(); it != mAsked.end();) {
      it = it->first[0] == 'p' ? mAsked.erase(it) : std::next(it);
    }
  }

  size_t Size() const { return mKnown.size(); }

  static constexpr size_t kMaxKnown = 4096;
  // Pages choose the URLs, so long ones are asked every time instead of kept.
  static constexpr size_t kMaxKey = 2048;

 private:
  struct Question {
    std::string key;
    std::vector<Then> then;
  };

  bool Settle(uint32_t aId, const TrackerVerdict& aVerdict, bool aKeep) {
    auto it = mWaiting.find(aId);
    if (it == mWaiting.end()) return false;
    Question q = std::move(it->second);
    mWaiting.erase(it);
    auto asked = mAsked.find(q.key);
    if (asked != mAsked.end() && asked->second == aId) {
      mAsked.erase(asked);
      if (aKeep && q.key.size() <= kMaxKey) {
        if (mOrder.size() >= kMaxKnown) {
          mKnown.erase(mOrder.front());
          mOrder.pop_front();
        }
        mKnown[q.key] = aVerdict;
        mOrder.push_back(std::move(q.key));
      }
    }
    for (Then& then : q.then) then(aVerdict);
    return true;
  }

  std::unordered_map<std::string, TrackerVerdict> mKnown;
  std::deque<std::string> mOrder;                     // of mKnown, oldest first
  std::unordered_map<std::string, uint32_t> mAsked;  // whose answer is kept
  std::map<uint32_t, Question> mWaiting;
  uint32_t mLastId;
};

}  // namespace dhyana

#endif
