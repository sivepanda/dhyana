/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "gtest/gtest.h"

#include "mozilla/Preferences.h"
#include "mozilla/nsZenEngineService.h"
#include "mozilla/nsZenMockBackend.h"
#include "nsCOMPtr.h"
#include "nsIZenEngineBackend.h"
#include "nsIZenEngineService.h"
#include "nsServiceManagerUtils.h"

namespace {

/** A backend whose availability the test controls. */
class ZenFakeEngineBackend final : public nsIZenEngineBackend {
 public:
  NS_DECL_ISUPPORTS

  ZenFakeEngineBackend(const nsACString& aId, bool aAvailable)
      : mId(aId), mAvailable(aAvailable) {}

  NS_IMETHOD GetId(nsACString& aId) override {
    aId = mId;
    return NS_OK;
  }
  NS_IMETHOD GetVersion(nsACString& aVersion) override {
    aVersion.AssignLiteral("0");
    return NS_OK;
  }
  NS_IMETHOD GetAvailable(bool* aAvailable) override {
    *aAvailable = mAvailable;
    return NS_OK;
  }
  NS_IMETHOD Init(const nsAString&) override { return NS_OK; }
  NS_IMETHOD Shutdown() override { return NS_OK; }
  NS_IMETHOD GetContext(uint32_t, bool, nsIZenEngineContext**) override {
    return NS_ERROR_NOT_IMPLEMENTED;
  }
  NS_IMETHOD CreateView(nsIZenEngineContext*, JS::Handle<JS::Value>,
                        JSContext*, nsIZenEngineView**) override {
    return NS_ERROR_NOT_IMPLEMENTED;
  }

  bool mAvailable;

 private:
  ~ZenFakeEngineBackend() = default;
  nsCString mId;
};

NS_IMPL_ISUPPORTS(ZenFakeEngineBackend, nsIZenEngineBackend)

nsCOMPtr<nsIZenEngineService> GetZenEngineService() {
  nsCOMPtr<nsIZenEngineService> service =
      do_GetService(ZEN_ENGINE_SERVICE_CONTRACTID);
  return service;
}

nsCOMPtr<nsIZenEngineBackend> GetZenBackend(nsIZenEngineService* aService,
                                            const char* aId) {
  nsCOMPtr<nsIZenEngineBackend> backend;
  EXPECT_EQ(aService->GetBackend(nsDependentCString(aId),
                                 getter_AddRefs(backend)),
            NS_OK);
  return backend;
}

bool ZenEngineListed(nsIZenEngineService* aService, const char* aId) {
  nsTArray<nsCString> engines;
  EXPECT_EQ(aService->GetAvailableEngines(engines), NS_OK);
  return engines.Contains(nsDependentCString(aId));
}

/** Sets the mock pref for the scope of a test and restores it after. */
class ZenMockPrefScope {
 public:
  explicit ZenMockPrefScope(bool aEnabled) {
    (void)mozilla::Preferences::SetBool(ZEN_MOCK_ENGINE_PREF, aEnabled);
  }
  ~ZenMockPrefScope() {
    (void)mozilla::Preferences::ClearUser(ZEN_MOCK_ENGINE_PREF);
  }
};

}  // namespace

TEST(ZenEngineService, ServiceExists)
{
  EXPECT_TRUE(GetZenEngineService());
}

TEST(ZenEngineService, UnknownEngineIsNullNotError)
{
  nsCOMPtr<nsIZenEngineService> service = GetZenEngineService();
  ASSERT_TRUE(service);
  EXPECT_FALSE(GetZenBackend(service, "no-such-engine"));
  EXPECT_FALSE(GetZenBackend(service, ""));
  EXPECT_FALSE(ZenEngineListed(service, "no-such-engine"));
}

TEST(ZenEngineService, UnbuiltEnginesDoNotCrash)
{
  nsCOMPtr<nsIZenEngineService> service = GetZenEngineService();
  ASSERT_TRUE(service);
  // Blink is only built with ZEN_ENGINE_BLINK and WebKit not at all yet;
  // either way the lookup must succeed and agree with availableEngines.
  for (const char* id : {"blink", "webkit"}) {
    nsCOMPtr<nsIZenEngineBackend> backend = GetZenBackend(service, id);
    EXPECT_EQ(!!backend, ZenEngineListed(service, id)) << id;
    if (backend) {
      nsCString backendId;
      backend->GetId(backendId);
      EXPECT_TRUE(backendId.Equals(id));
    }
  }
}

TEST(ZenEngineService, RegisterAndUnregister)
{
  nsCOMPtr<nsIZenEngineService> service = GetZenEngineService();
  ASSERT_TRUE(service);
  RefPtr<ZenFakeEngineBackend> fake =
      new ZenFakeEngineBackend("gtest-fake"_ns, true);

  EXPECT_EQ(service->RegisterBackend("gtest-fake"_ns, fake), NS_OK);
  nsCOMPtr<nsIZenEngineBackend> found = GetZenBackend(service, "gtest-fake");
  EXPECT_EQ(found.get(), static_cast<nsIZenEngineBackend*>(fake));
  EXPECT_TRUE(ZenEngineListed(service, "gtest-fake"));

  EXPECT_EQ(service->UnregisterBackend("gtest-fake"_ns), NS_OK);
  EXPECT_FALSE(GetZenBackend(service, "gtest-fake"));
  EXPECT_FALSE(ZenEngineListed(service, "gtest-fake"));

  // Unregistering twice is harmless.
  EXPECT_EQ(service->UnregisterBackend("gtest-fake"_ns), NS_OK);
}

TEST(ZenEngineService, RegisterRejectsBadArguments)
{
  nsCOMPtr<nsIZenEngineService> service = GetZenEngineService();
  ASSERT_TRUE(service);
  RefPtr<ZenFakeEngineBackend> fake =
      new ZenFakeEngineBackend("gtest-fake"_ns, true);
  EXPECT_NE(service->RegisterBackend(""_ns, fake), NS_OK);
  EXPECT_NE(service->RegisterBackend("gtest-fake"_ns, nullptr), NS_OK);
  EXPECT_FALSE(GetZenBackend(service, "gtest-fake"));
}

TEST(ZenEngineService, UnavailableBackendIsHidden)
{
  nsCOMPtr<nsIZenEngineService> service = GetZenEngineService();
  ASSERT_TRUE(service);
  RefPtr<ZenFakeEngineBackend> fake =
      new ZenFakeEngineBackend("gtest-off"_ns, false);
  ASSERT_EQ(service->RegisterBackend("gtest-off"_ns, fake), NS_OK);

  EXPECT_FALSE(GetZenBackend(service, "gtest-off"));
  EXPECT_FALSE(ZenEngineListed(service, "gtest-off"));

  // Availability is checked on every call.
  fake->mAvailable = true;
  EXPECT_TRUE(GetZenBackend(service, "gtest-off"));
  EXPECT_TRUE(ZenEngineListed(service, "gtest-off"));

  service->UnregisterBackend("gtest-off"_ns);
}

TEST(ZenEngineService, ExplicitRegistrationWinsOverCategory)
{
  nsCOMPtr<nsIZenEngineService> service = GetZenEngineService();
  ASSERT_TRUE(service);
  ZenMockPrefScope pref(true);
  RefPtr<ZenFakeEngineBackend> fake =
      new ZenFakeEngineBackend("mock"_ns, true);
  ASSERT_EQ(service->RegisterBackend("mock"_ns, fake), NS_OK);
  EXPECT_EQ(GetZenBackend(service, "mock").get(),
            static_cast<nsIZenEngineBackend*>(fake));
  service->UnregisterBackend("mock"_ns);

  // The category-registered mock is back.
  nsCOMPtr<nsIZenEngineBackend> mock = GetZenBackend(service, "mock");
  ASSERT_TRUE(mock);
  EXPECT_NE(mock.get(), static_cast<nsIZenEngineBackend*>(fake));
}

TEST(ZenEngineService, MockFollowsPref)
{
  nsCOMPtr<nsIZenEngineService> service = GetZenEngineService();
  ASSERT_TRUE(service);
  {
    ZenMockPrefScope pref(false);
    EXPECT_FALSE(GetZenBackend(service, "mock"));
    EXPECT_FALSE(ZenEngineListed(service, "mock"));
  }
  {
    ZenMockPrefScope pref(true);
    nsCOMPtr<nsIZenEngineBackend> mock = GetZenBackend(service, "mock");
    ASSERT_TRUE(mock);
    EXPECT_TRUE(ZenEngineListed(service, "mock"));

    nsCString id;
    EXPECT_EQ(mock->GetId(id), NS_OK);
    EXPECT_TRUE(id.EqualsLiteral("mock"));

    // The backend is a singleton.
    EXPECT_EQ(GetZenBackend(service, "mock").get(), mock.get());
  }
}

TEST(ZenEngineService, MockContextsAreCached)
{
  nsCOMPtr<nsIZenEngineService> service = GetZenEngineService();
  ASSERT_TRUE(service);
  ZenMockPrefScope pref(true);
  nsCOMPtr<nsIZenEngineBackend> mock = GetZenBackend(service, "mock");
  ASSERT_TRUE(mock);

  nsCOMPtr<nsIZenEngineContext> a, b, priv;
  ASSERT_EQ(mock->GetContext(3, false, getter_AddRefs(a)), NS_OK);
  ASSERT_EQ(mock->GetContext(3, false, getter_AddRefs(b)), NS_OK);
  ASSERT_EQ(mock->GetContext(3, true, getter_AddRefs(priv)), NS_OK);
  EXPECT_EQ(a.get(), b.get());
  EXPECT_NE(a.get(), priv.get());

  uint32_t userContextId = 0;
  bool isPrivate = true;
  nsString dataDir;
  a->GetUserContextId(&userContextId);
  a->GetIsPrivate(&isPrivate);
  a->GetDataDir(dataDir);
  EXPECT_EQ(userContextId, 3u);
  EXPECT_FALSE(isPrivate);
  EXPECT_FALSE(dataDir.IsVoid());

  priv->GetIsPrivate(&isPrivate);
  priv->GetDataDir(dataDir);
  EXPECT_TRUE(isPrivate);
  EXPECT_TRUE(dataDir.IsVoid());
}
