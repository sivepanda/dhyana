/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef mozilla_ZenEngineHistoryEntry_h_
#define mozilla_ZenEngineHistoryEntry_h_

#include "nsIZenEngineView.h"
#include "nsString.h"

namespace zen {

/**
 * @brief A plain nsIZenEngineHistoryEntry that every backend can use to
 * report its session history.
 */
class nsZenEngineHistoryEntry final : public nsIZenEngineHistoryEntry {
 public:
  NS_DECL_ISUPPORTS
  NS_DECL_NSIZENENGINEHISTORYENTRY

  nsZenEngineHistoryEntry(const nsACString& aURL, const nsAString& aTitle)
      : mURL(aURL), mTitle(aTitle) {}

  const nsCString& URL() const { return mURL; }
  const nsString& Title() const { return mTitle; }
  void SetURL(const nsACString& aURL) { mURL = aURL; }
  void SetTitle(const nsAString& aTitle) { mTitle = aTitle; }

 private:
  ~nsZenEngineHistoryEntry() = default;

  nsCString mURL;
  nsString mTitle;
};

}  // namespace zen

#endif  // mozilla_ZenEngineHistoryEntry_h_
