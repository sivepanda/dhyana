/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef mozilla_ZenMockView_h_
#define mozilla_ZenMockView_h_

#include "nsCOMPtr.h"
#include "nsCycleCollectionParticipant.h"
#include "nsIZenEngineContext.h"
#include "nsIZenEngineMockView.h"
#include "nsIZenEngineView.h"
#include "nsIZenEngineViewDelegate.h"
#include "nsString.h"
#include "nsTArray.h"
#include "mozilla/nsZenEngineHistoryEntry.h"

namespace mozilla::dom {
class Promise;
}

namespace zen {

/**
 * @brief A view of the mock engine. Keeps a real session history, records
 * input, and fires delegate callbacks on its own schedule. The behaviour is
 * a contract for the engine-tabs tests; see src/zen/engines/README.md.
 */
class nsZenMockView final : public nsIZenEngineView,
                            public nsIZenEngineIME,
                            public nsIZenEngineMockView {
 public:
  NS_DECL_CYCLE_COLLECTING_ISUPPORTS
  NS_DECL_CYCLE_COLLECTION_CLASS_AMBIGUOUS(nsZenMockView, nsIZenEngineView)
  NS_DECL_NSIZENENGINEVIEW
  NS_DECL_NSIZENENGINEIME
  NS_DECL_NSIZENENGINEMOCKVIEW

  explicit nsZenMockView(nsIZenEngineContext* aContext);

  bool IsClosed() const { return mClosed; }

 private:
  ~nsZenMockView() = default;

  /** Queues the four load callbacks for the current history entry. */
  void QueueLoadCallbacks();

  /** Fires the load callbacks, unless the view was closed meanwhile. */
  void FireLoadCallbacks(const nsCString& aURL, const nsString& aTitle,
                         bool aCanGoBack, bool aCanGoForward);

  void RecordInput(const nsACString& aJSONObject);

  nsCOMPtr<nsIZenEngineContext> mContext;
  nsCOMPtr<nsIZenEngineViewDelegate> mDelegate;
  RefPtr<mozilla::dom::Promise> mLastRequestResult;

  nsTArray<RefPtr<nsZenEngineHistoryEntry>> mEntries;
  int32_t mIndex = -1;

  nsTArray<nsCString> mRecordedInput;
  uint32_t mEmittedRequestCount = 0;

  bool mClosed = false;
};

}  // namespace zen

#endif  // mozilla_ZenMockView_h_
