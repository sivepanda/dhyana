/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Smoke test: start the real CEF runtime, let the external pump run for a
// moment, then shut it down. CEF can only be initialized once per process,
// so all of it lives in one test.

#include "gtest/gtest.h"

#include "nsDebug.h"

#include "mozilla/SpinEventLoopUntil.h"
#include "mozilla/zen/ZenCefRuntime.h"
#include "nsDirectoryServiceDefs.h"
#include "nsDirectoryServiceUtils.h"
#include "nsITimer.h"
#include "nsString.h"

using mozilla::zen::ZenCefRuntime;

TEST(ZenCefRuntime, StartAndStop)
{
  ASSERT_TRUE(ZenCefRuntime::IsAvailable())
      << "CEF files missing from dist/bin/engines/blink";
  if (!ZenCefRuntime::CanRunInProcess()) {
    // Expected in every mozjemalloc build until CEF runs out of process or
    // the allocators are reconciled; see ZenCefRuntime::CanRunInProcess.
    EXPECT_EQ(ZenCefRuntime::EnsureStarted(), NS_ERROR_NOT_AVAILABLE);
    EXPECT_FALSE(ZenCefRuntime::IsStarted());
    // Not GTEST_SKIP: Gecko's gtest reporter logs skipped tests as FAIL.
    printf_stderr(
        "ZenCefRuntime: refused in a mozjemalloc process, as expected; the "
        "start/stop part needs DHANYA_CEF_FORCE_INPROCESS=1 and a build "
        "where libcef can share the allocator\n");
    return;
  }
  EXPECT_FALSE(ZenCefRuntime::IsStarted());

  nsCOMPtr<nsIFile> cache;
  ASSERT_TRUE(NS_SUCCEEDED(
      NS_GetSpecialDirectory(NS_OS_TEMP_DIR, getter_AddRefs(cache))));
  ASSERT_TRUE(NS_SUCCEEDED(cache->AppendNative("zen-cef-gtest"_ns)));
  ASSERT_TRUE(
      NS_SUCCEEDED(cache->CreateUnique(nsIFile::DIRECTORY_TYPE, 0700)));

  ASSERT_TRUE(NS_SUCCEEDED(ZenCefRuntime::EnsureStarted(cache)));
  EXPECT_TRUE(ZenCefRuntime::IsStarted());
  // Idempotent while running.
  EXPECT_TRUE(NS_SUCCEEDED(ZenCefRuntime::EnsureStarted(cache)));

  nsAutoCString version;
  ZenCefRuntime::GetVersion(version);
  EXPECT_NE(version.Find("chromium-"), kNotFound) << version.get();

  // Let the external message pump run on this (the main) thread.
  bool done = false;
  nsCOMPtr<nsITimer> timer;
  ASSERT_TRUE(NS_SUCCEEDED(NS_NewTimerWithCallback(
      getter_AddRefs(timer), [&done](nsITimer*) { done = true; }, 1000,
      nsITimer::TYPE_ONE_SHOT, "TestZenCefRuntime"_ns)));
  mozilla::SpinEventLoopUntil("TestZenCefRuntime"_ns, [&] { return done; });
  EXPECT_TRUE(ZenCefRuntime::IsStarted());

  ZenCefRuntime::Shutdown();
  EXPECT_FALSE(ZenCefRuntime::IsStarted());
  // CEF cannot be initialized twice in one process.
  EXPECT_EQ(ZenCefRuntime::EnsureStarted(cache), NS_ERROR_NOT_AVAILABLE);

  cache->Remove(true);
}
