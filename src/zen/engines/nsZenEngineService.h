/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef mozilla_ZenEngineService_h_
#define mozilla_ZenEngineService_h_

#include "nsCOMPtr.h"
#include "nsIObserver.h"
#include "nsIZenEngineBackend.h"
#include "nsIZenEngineService.h"
#include "nsString.h"
#include "nsTHashMap.h"

#define ZEN_ENGINE_SERVICE_CONTRACTID "@mozilla.org/zen/engine-service;1"

/** Category a backend adds itself to: entry = engine id, value = contract. */
#define ZEN_ENGINE_BACKEND_CATEGORY "zen-engine-backends"

/** Prefix of backend contract ids; append the engine id. */
#define ZEN_ENGINE_BACKEND_CONTRACTID_PREFIX \
  "@mozilla.org/zen/engine-backend;1?engine="

namespace zen {

class nsZenEngineService final : public nsIZenEngineService,
                                 public nsIObserver {
 public:
  NS_DECL_ISUPPORTS
  NS_DECL_NSIZENENGINESERVICE
  NS_DECL_NSIOBSERVER

  nsZenEngineService() = default;

  /** Called once by the component manager. */
  nsresult Init();

 private:
  ~nsZenEngineService() = default;

  /** The backend for an id, available or not; null when there is none. */
  already_AddRefed<nsIZenEngineBackend> FindBackend(const nsACString& aId);

  /** Ids registered explicitly or through the category, without dupes. */
  void CollectEngineIds(nsTArray<nsCString>& aIds);

  nsTHashMap<nsCStringHashKey, nsCOMPtr<nsIZenEngineBackend>> mRegistered;
  bool mShutdown = false;
};

}  // namespace zen

#endif  // mozilla_ZenEngineService_h_
