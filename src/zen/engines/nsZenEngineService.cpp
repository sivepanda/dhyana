/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "nsZenEngineService.h"

#include "mozilla/Preferences.h"
#include "mozilla/Services.h"
#include "nsComponentManagerUtils.h"
#include "nsICategoryManager.h"
#include "nsIObserverService.h"
#include "nsISimpleEnumerator.h"
#include "nsServiceManagerUtils.h"
#include "nsXPCOMCID.h"

namespace zen {

namespace {

/** Known engines, listed first and in this order by availableEngines. */
constexpr nsLiteralCString kKnownEngineIds[] = {"blink"_ns, "webkit"_ns,
                                                "mock"_ns};

/**
 * Whether the pref zen.engines.<id>.enabled allows instantiating a category
 * backend. Real engines default to enabled, the test mock to disabled.
 */
bool IsEngineEnabledByPref(const nsACString& aId) {
  nsAutoCString pref("zen.engines.");
  pref.Append(aId);
  pref.AppendLiteral(".enabled");
  return mozilla::Preferences::GetBool(pref.get(),
                                       !aId.EqualsLiteral("mock"));
}

}  // namespace

NS_IMPL_ISUPPORTS(nsZenEngineService, nsIZenEngineService, nsIObserver)

nsresult nsZenEngineService::Init() {
  nsCOMPtr<nsIObserverService> obs = mozilla::services::GetObserverService();
  NS_ENSURE_TRUE(obs, NS_ERROR_UNEXPECTED);
  return obs->AddObserver(this, "xpcom-shutdown", false);
}

NS_IMETHODIMP
nsZenEngineService::Observe(nsISupports* aSubject, const char* aTopic,
                            const char16_t* aData) {
  if (!strcmp(aTopic, "xpcom-shutdown")) {
    mShutdown = true;
    mRegistered.Clear();
    nsCOMPtr<nsIObserverService> obs = mozilla::services::GetObserverService();
    if (obs) {
      obs->RemoveObserver(this, "xpcom-shutdown");
    }
  }
  return NS_OK;
}

already_AddRefed<nsIZenEngineBackend> nsZenEngineService::FindBackend(
    const nsACString& aId) {
  if (mShutdown || aId.IsEmpty()) {
    return nullptr;
  }
  if (nsCOMPtr<nsIZenEngineBackend> backend = mRegistered.Get(aId)) {
    return backend.forget();
  }

  // Don't even instantiate a backend that is switched off.
  if (!IsEngineEnabledByPref(aId)) {
    return nullptr;
  }
  nsCOMPtr<nsICategoryManager> catMan =
      do_GetService(NS_CATEGORYMANAGER_CONTRACTID);
  if (!catMan) {
    return nullptr;
  }
  nsCString contractId;
  nsresult rv = catMan->GetCategoryEntry(
      nsLiteralCString(ZEN_ENGINE_BACKEND_CATEGORY), aId, contractId);
  if (NS_FAILED(rv) || contractId.IsEmpty()) {
    return nullptr;
  }
  // A backend that fails to construct is treated as not built.
  nsCOMPtr<nsIZenEngineBackend> backend = do_GetService(contractId.get(), &rv);
  if (NS_FAILED(rv)) {
    return nullptr;
  }
  return backend.forget();
}

void nsZenEngineService::CollectEngineIds(nsTArray<nsCString>& aIds) {
  for (const auto& id : kKnownEngineIds) {
    aIds.AppendElement(id);
  }
  for (const auto& key : mRegistered.Keys()) {
    if (!aIds.Contains(key)) {
      aIds.AppendElement(key);
    }
  }

  nsCOMPtr<nsICategoryManager> catMan =
      do_GetService(NS_CATEGORYMANAGER_CONTRACTID);
  if (!catMan) {
    return;
  }
  nsCOMPtr<nsISimpleEnumerator> entries;
  if (NS_FAILED(catMan->EnumerateCategory(
          nsLiteralCString(ZEN_ENGINE_BACKEND_CATEGORY),
          getter_AddRefs(entries)))) {
    return;
  }
  bool hasMore = false;
  while (NS_SUCCEEDED(entries->HasMoreElements(&hasMore)) && hasMore) {
    nsCOMPtr<nsISupports> next;
    if (NS_FAILED(entries->GetNext(getter_AddRefs(next)))) {
      break;
    }
    nsCOMPtr<nsICategoryEntry> entry = do_QueryInterface(next);
    if (!entry) {
      continue;
    }
    nsCString id;
    if (NS_SUCCEEDED(entry->GetEntry(id)) && !id.IsEmpty() &&
        !aIds.Contains(id)) {
      aIds.AppendElement(id);
    }
  }
}

NS_IMETHODIMP
nsZenEngineService::GetBackend(const nsACString& aEngineId,
                               nsIZenEngineBackend** aBackend) {
  NS_ENSURE_ARG_POINTER(aBackend);
  *aBackend = nullptr;
  nsCOMPtr<nsIZenEngineBackend> backend = FindBackend(aEngineId);
  if (!backend) {
    return NS_OK;
  }
  bool available = false;
  if (NS_FAILED(backend->GetAvailable(&available)) || !available) {
    return NS_OK;
  }
  backend.forget(aBackend);
  return NS_OK;
}

NS_IMETHODIMP
nsZenEngineService::GetAvailableEngines(nsTArray<nsCString>& aEngines) {
  aEngines.Clear();
  if (mShutdown) {
    return NS_OK;
  }
  nsTArray<nsCString> ids;
  CollectEngineIds(ids);
  for (const auto& id : ids) {
    nsCOMPtr<nsIZenEngineBackend> backend;
    GetBackend(id, getter_AddRefs(backend));
    if (backend) {
      aEngines.AppendElement(id);
    }
  }
  return NS_OK;
}

NS_IMETHODIMP
nsZenEngineService::RegisterBackend(const nsACString& aEngineId,
                                    nsIZenEngineBackend* aBackend) {
  NS_ENSURE_ARG(aBackend);
  NS_ENSURE_TRUE(!aEngineId.IsEmpty(), NS_ERROR_INVALID_ARG);
  NS_ENSURE_TRUE(!mShutdown, NS_ERROR_ILLEGAL_DURING_SHUTDOWN);
  mRegistered.InsertOrUpdate(aEngineId, aBackend);
  return NS_OK;
}

NS_IMETHODIMP
nsZenEngineService::UnregisterBackend(const nsACString& aEngineId) {
  mRegistered.Remove(aEngineId);
  return NS_OK;
}

}  // namespace zen
