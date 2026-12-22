/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "nsZenMockBackend.h"
#include "nsZenMockView.h"

#include "mozilla/ErrorResult.h"
#include "mozilla/Preferences.h"
#include "mozilla/dom/Promise.h"
#include "xpcpublic.h"

namespace zen {

using mozilla::ErrorResult;
using mozilla::dom::Promise;

namespace {

nsresult CreatePromise(JSContext* aCx, Promise** aPromise) {
  nsIGlobalObject* global = xpc::CurrentNativeGlobal(aCx);
  NS_ENSURE_TRUE(global, NS_ERROR_UNEXPECTED);
  ErrorResult rv;
  RefPtr<Promise> promise = Promise::Create(global, rv);
  if (rv.Failed()) {
    return rv.StealNSResult();
  }
  promise.forget(aPromise);
  return NS_OK;
}

}  // namespace

// nsZenMockContext

NS_IMPL_ISUPPORTS(nsZenMockContext, nsIZenEngineContext)

NS_IMETHODIMP
nsZenMockContext::GetUserContextId(uint32_t* aUserContextId) {
  *aUserContextId = mUserContextId;
  return NS_OK;
}

NS_IMETHODIMP
nsZenMockContext::GetIsPrivate(bool* aIsPrivate) {
  *aIsPrivate = mIsPrivate;
  return NS_OK;
}

NS_IMETHODIMP
nsZenMockContext::GetDataDir(nsAString& aDataDir) {
  aDataDir = mDataDir;
  return NS_OK;
}

NS_IMETHODIMP
nsZenMockContext::ClearData(uint32_t aFlags, const nsACString& aOrigin,
                            JSContext* aCx, Promise** aPromise) {
  RefPtr<Promise> promise;
  nsresult rv = CreatePromise(aCx, getter_AddRefs(promise));
  NS_ENSURE_SUCCESS(rv, rv);
  promise->MaybeResolveWithUndefined();
  promise.forget(aPromise);
  return NS_OK;
}

// nsZenMockBackend

NS_IMPL_ISUPPORTS(nsZenMockBackend, nsIZenEngineBackend)

NS_IMETHODIMP
nsZenMockBackend::GetId(nsACString& aId) {
  aId.AssignLiteral("mock");
  return NS_OK;
}

NS_IMETHODIMP
nsZenMockBackend::GetVersion(nsACString& aVersion) {
  aVersion.AssignLiteral("1.0");
  return NS_OK;
}

NS_IMETHODIMP
nsZenMockBackend::GetAvailable(bool* aAvailable) {
  *aAvailable = mozilla::Preferences::GetBool(ZEN_MOCK_ENGINE_PREF, false);
  return NS_OK;
}

NS_IMETHODIMP
nsZenMockBackend::Init(const nsAString& aProfileDir) {
  mProfileDir = aProfileDir;
  mInitialized = true;
  return NS_OK;
}

NS_IMETHODIMP
nsZenMockBackend::Shutdown() {
  mInitialized = false;
  mContexts.Clear();
  return NS_OK;
}

NS_IMETHODIMP
nsZenMockBackend::GetContext(uint32_t aUserContextId, bool aIsPrivate,
                             nsIZenEngineContext** aContext) {
  NS_ENSURE_ARG_POINTER(aContext);
  nsAutoCString key;
  key.AppendInt(aUserContextId);
  key.Append(aIsPrivate ? ":private" : ":normal");

  nsCOMPtr<nsIZenEngineContext>& context = mContexts.LookupOrInsert(key);
  if (!context) {
    nsString dataDir;
    if (aIsPrivate) {
      dataDir.SetIsVoid(true);
    } else {
      // Never written to; reported so callers see the real layout.
      dataDir = mProfileDir;
      dataDir.AppendLiteral("/engines/mock/ctx-");
      dataDir.AppendInt(aUserContextId);
    }
    context = new nsZenMockContext(aUserContextId, aIsPrivate, dataDir);
  }
  nsCOMPtr<nsIZenEngineContext> result = context;
  result.forget(aContext);
  return NS_OK;
}

NS_IMETHODIMP
nsZenMockBackend::CreateView(nsIZenEngineContext* aContext,
                             JS::Handle<JS::Value> aOpts, JSContext* aCx,
                             nsIZenEngineView** aView) {
  NS_ENSURE_ARG_POINTER(aView);
  bool available = false;
  GetAvailable(&available);
  NS_ENSURE_TRUE(available, NS_ERROR_NOT_AVAILABLE);

  nsCOMPtr<nsIZenEngineContext> context = aContext;
  if (!context) {
    nsresult rv = GetContext(0, false, getter_AddRefs(context));
    NS_ENSURE_SUCCESS(rv, rv);
  }
  RefPtr<nsZenMockView> view = new nsZenMockView(context);
  view.forget(aView);
  return NS_OK;
}

}  // namespace zen
