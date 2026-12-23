/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef dhanya_TrackerVerdicts_h
#define dhanya_TrackerVerdicts_h

#include <stddef.h>
#include <stdint.h>

#include <deque>
#include <functional>
#include <map>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

// Gecko's answers about trackers, without CEF so that the host test can check
// it alone. HostTrackers.cpp uses it. One thread only.

namespace dhanya {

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

class TrackerVerdicts {
 public:
  using Then = std::function<void(bool aAllow)>;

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
  bool Answer(uint32_t aId, bool aAllow) { return Settle(aId, aAllow, true); }
  // There is no answer: blocks, and asks again next time.
  bool Fail(uint32_t aId) { return Settle(aId, false, false); }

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

  bool Settle(uint32_t aId, bool aAllow, bool aKeep) {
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
        mKnown[q.key] = aAllow;
        mOrder.push_back(std::move(q.key));
      }
    }
    for (Then& then : q.then) then(aAllow);
    return true;
  }

  std::unordered_map<std::string, bool> mKnown;
  std::deque<std::string> mOrder;                     // of mKnown, oldest first
  std::unordered_map<std::string, uint32_t> mAsked;  // whose answer is kept
  std::map<uint32_t, Question> mWaiting;
  uint32_t mLastId;
};

}  // namespace dhanya

#endif
