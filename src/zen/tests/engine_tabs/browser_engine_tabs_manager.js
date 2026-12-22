/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

add_setup(setupEngineTabs);

add_task(function test_data_dirs() {
  let root = PathUtils.join(PathUtils.profileDir, "engines");
  Assert.equal(
    gZenEngineManager.dataDirFor("blink", 0, false),
    PathUtils.join(root, "blink", "ctx-0"),
    "The default container"
  );
  Assert.equal(
    gZenEngineManager.dataDirFor("blink", 3, false),
    PathUtils.join(root, "blink", "ctx-3"),
    "Containers get a subfolder"
  );
  Assert.equal(
    gZenEngineManager.dataDirFor("webkit", 3, true),
    null,
    "Private browsing keeps data in memory"
  );
});

add_task(function test_availability() {
  Assert.ok(gZenEngineManager.isAvailable("gecko"), "Gecko always is");
  Assert.ok(!gZenEngineManager.isAvailable("netscape"), "Unknown engines aren't");
  let engines = gZenEngineManager.availableEngines;
  Assert.equal(engines[0], "gecko", "Gecko comes first");
  Assert.ok(engines.includes("mock"), "Mock is listed while its pref is on");
});

add_task(async function test_engine_starts_lazily_per_container() {
  gZenEngineManager.resetForTesting();
  Assert.ok(!gZenEngineManager.isInitialized("mock"), "Not started yet");

  let tab = await openMockTab(MOCK_URL_1, { select: false });
  Assert.ok(gZenEngineManager.isInitialized("mock"), "Started by the first tab");
  Assert.ok(
    await IOUtils.exists(gZenEngineManager.dataDirFor("mock", 0, false)),
    "The engine's data folder exists"
  );

  let containerTab = await openMockTab(MOCK_URL_2, {
    select: false,
    userContextId: 2,
  });
  Assert.equal(containerTab.linkedBrowser.userContextId, 2, "Container tab");
  Assert.ok(
    await IOUtils.exists(gZenEngineManager.dataDirFor("mock", 2, false)),
    "The container's data folder exists"
  );
  let ctx = gZenEngineManager.getContext("mock", 2, false);
  Assert.equal(
    ctx.dataDir,
    gZenEngineManager.dataDirFor("mock", 2, false),
    "The backend uses the folder the manager expects"
  );
  Assert.equal(ctx.userContextId, 2, "The context is for container 2");
  Assert.equal(
    ctx,
    gZenEngineManager.getContext("mock", 2, false),
    "One context per container"
  );
  Assert.notEqual(
    ctx,
    gZenEngineManager.getContext("mock", 0, false),
    "Containers don't share a context"
  );

  await removeTab(tab);
  await removeTab(containerTab);
});

// Private windows get their own in-memory context. Tested on the manager:
// opening a private window in this suite hangs the harness on the dev build.
add_task(async function test_private_context() {
  let ctx = gZenEngineManager.getContext("mock", 0, true);
  Assert.ok(ctx.isPrivate, "A private context");
  Assert.strictEqual(ctx.dataDir, null, "Private data stays in memory");
  Assert.notEqual(
    ctx,
    gZenEngineManager.getContext("mock", 0, false),
    "Private browsing has its own context"
  );
  let before = gZenEngineManager.liveViewCount("mock");
  let view = gZenEngineManager.createView("mock", { isPrivate: true });
  Assert.ok(view, "A view can be created in the private context");
  view.close();
  gZenEngineManager.releaseView("mock");
  Assert.equal(gZenEngineManager.liveViewCount("mock"), before, "Released");
});
