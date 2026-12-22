/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef mozilla_ZenMockBackend_h_
#define mozilla_ZenMockBackend_h_

#include "nsCOMPtr.h"
#include "nsIZenEngineBackend.h"
#include "nsIZenEngineContext.h"
#include "nsString.h"
#include "nsTHashMap.h"

/** Pref that makes the mock engine available. Defaults to false. */
#define ZEN_MOCK_ENGINE_PREF "zen.engines.mock.enabled"

namespace zen {

/** @brief Data context of the mock engine. It stores nothing. */
class nsZenMockContext final : public nsIZenEngineContext {
 public:
  NS_DECL_ISUPPORTS
  NS_DECL_NSIZENENGINECONTEXT

  nsZenMockContext(uint32_t aUserContextId, bool aIsPrivate,
                   const nsAString& aDataDir)
      : mUserContextId(aUserContextId),
        mIsPrivate(aIsPrivate),
        mDataDir(aDataDir) {}

 private:
  ~nsZenMockContext() = default;

  uint32_t mUserContextId;
  bool mIsPrivate;
  nsString mDataDir;
};

/**
 * @brief Deterministic engine for tests. Available while the pref
 * zen.engines.mock.enabled is true. See src/zen/engines/README.md.
 */
class nsZenMockBackend final : public nsIZenEngineBackend {
 public:
  NS_DECL_ISUPPORTS
  NS_DECL_NSIZENENGINEBACKEND

  nsZenMockBackend() = default;

 private:
  ~nsZenMockBackend() = default;

  nsString mProfileDir;
  bool mInitialized = false;
  nsTHashMap<nsCStringHashKey, nsCOMPtr<nsIZenEngineContext>> mContexts;
};

}  // namespace zen

#endif  // mozilla_ZenMockBackend_h_
