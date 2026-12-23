/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "nsZenEngineHistoryEntry.h"

namespace zen {

NS_IMPL_ISUPPORTS(nsZenEngineHistoryEntry, nsIZenEngineHistoryEntry)

NS_IMETHODIMP
nsZenEngineHistoryEntry::GetUrl(nsACString& aURL) {
  aURL = mURL;
  return NS_OK;
}

NS_IMETHODIMP
nsZenEngineHistoryEntry::GetTitle(nsAString& aTitle) {
  aTitle = mTitle;
  return NS_OK;
}

}  // namespace zen
