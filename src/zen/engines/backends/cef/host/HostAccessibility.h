/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Accessibility of one Blink view: Chromium's accessibility trees go to
// Gecko as A11Y_UPDATE streams (DhanyaHostAccessibility.h), and A11Y_ACTION
// comes back. Nothing is collected before A11Y_ENABLE. UI thread only.

#ifndef DhanyaHostAccessibilityImpl_h
#define DhanyaHostAccessibilityImpl_h

#include <deque>
#include <map>
#include <string>
#include <vector>

#include "DhanyaHostProtocol.h"
#include "include/cef_accessibility_handler.h"
#include "include/cef_browser.h"
#include "include/cef_devtools_message_observer.h"

namespace dhanya {

class HostAccessibility final : public CefAccessibilityHandler,
                                public CefDevToolsMessageObserver {
 public:
  HostAccessibility() = default;

  // A11Y_ENABLE.
  void Enable(CefRefPtr<CefBrowser> aBrowser, uint32_t aViewId);
  // Also when the view closes or its renderer dies.
  void Disable();
  bool Enabled() const { return !!mBrowser; }

  // A11Y_ACTION.
  void Action(const DhanyaA11yAction& aAction, const std::string& aText,
              const std::string& aEndText);
  void OnScroll(double aX, double aY);

  // CefAccessibilityHandler
  void OnAccessibilityTreeChange(CefRefPtr<CefValue> aValue) override;
  void OnAccessibilityLocationChange(CefRefPtr<CefValue> aValue) override;

  // CefDevToolsMessageObserver
  bool OnDevToolsMessage(CefRefPtr<CefBrowser>, const void* aMessage,
                         size_t aSize) override;
  void OnDevToolsAgentDetached(CefRefPtr<CefBrowser>) override;

 private:
  using Dict = CefRefPtr<CefDictionaryValue>;

  uint32_t TreeNumber(const std::string& aId);
  void WriteTreeData(uint32_t aTree, Dict aData);
  void WriteNode(Dict aNode);
  void WriteBounds(int32_t aContainer, Dict aRect, const std::string& aTransform);
  void WriteAttributes(Dict aAttributes);
  void Flush();

  // An action on its way through the DevTools protocol: the sessions that
  // may own its node are tried in turn, each in up to three steps.
  struct Job {
    DhanyaA11yAction action;
    std::string text, endText;
    std::vector<std::string> sessions;  // "" is the page itself
    size_t session = 0;
    int step = 0;
    std::string object;  // the resolved node, as a DevTools object id
    int messageId = 0;
  };
  void Connect();
  int Call(const char* aMethod, const std::string& aSession, Dict aParams);
  void StartJob(Job& aJob);
  void JobAnswer(Job& aJob, bool aOk, Dict aResult);
  void NextJob();

  CefRefPtr<CefBrowser> mBrowser;  // null: off
  uint32_t mViewId = 0;

  struct Tree {
    uint32_t number;
    std::string url;
  };
  std::map<std::string, Tree> mTrees;  // by Chromium's tree id
  uint32_t mNextTree = 1;
  std::string mOut;  // the stream being written

  CefRefPtr<CefRegistration> mDevTools;
  int mNextMessage = 0;
  // Out-of-process frames: DevTools session id -> URL.
  std::map<std::string, std::string> mSessions;
  std::deque<Job> mJobs;

  IMPLEMENT_REFCOUNTING(HostAccessibility);
};

}  // namespace dhanya

#endif
