/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const notice = () => document.querySelector("zen-sidebar-notification");
const part = selector => notice().shadowRoot.querySelector(selector);
const link = name => part(`[data-l10n-id="zen-build-update-${name}-tooltip"]`);
const heading = () =>
  part(".zen-sidebar-notification-heading").getAttribute("data-l10n-id");

const noticeGone = () =>
  TestUtils.waitForCondition(() => !notice(), "The notice is gone");

function click(element) {
  EventUtils.synthesizeMouseAtCenter(element, {}, window);
}

async function noticeSays(id) {
  await TestUtils.waitForCondition(
    () => notice()?.shadowRoot && heading() == `zen-build-update-${id}-heading`,
    `The notice says "${id}"`
  );
  await notice().updateComplete;
  // It slides in; clicks need its final place.
  await TestUtils.waitForCondition(
    () =>
      notice()
        .getAnimations()
        .every(a => a.playState != "running"),
    "The notice stands still"
  );
  await document.l10n.translateElements(
    notice().shadowRoot.querySelectorAll("[data-l10n-id]")
  );
}

add_task(async function test_no_location_no_contact() {
  await reset();
  Services.prefs.clearUserPref(kLocationPref);
  is(
    Services.prefs.getDefaultBranch("").getStringPref(kLocationPref),
    "",
    "No location is set by default"
  );
  await ZenBuildUpdates.check({ quiet: true });
  await ZenBuildUpdates.check();
  Assert.deepEqual(await calls(), [], "Nothing was started");
  ok(await IOUtils.exists(kRealHelper), "The build has the script");
});

add_task(async function test_notice_and_later() {
  await reset();
  await announce();
  await ZenBuildUpdates.check({ quiet: true });
  Assert.deepEqual(
    await calls(),
    ["--porcelain check --from laptop:builds"],
    "The location is passed on"
  );
  await noticeSays("ready");
  const lines = [
    ...notice().shadowRoot.querySelectorAll(
      ".zen-sidebar-notification-lines p"
    ),
  ].map(line => line.textContent);
  ok(lines[0].includes("2027"), `The date is there: ${lines[0]}`);
  Assert.deepEqual(
    lines.slice(1),
    ["Maps <b>works</b>", "Vim keys"],
    "The notes are plain text"
  );
  ok(link("install").hasAttribute("special"), "Updating stands out");

  click(link("later"));
  await noticeGone();
  is(
    Services.prefs.getStringPref("zen.updates.builds.dismissed"),
    kNewBuild,
    "The build was put off"
  );
  await ZenBuildUpdates.check({ quiet: true });
  ok(!notice(), "The same build isn't announced twice");
  is(ZenBuildUpdates.phase, "available", "The settings still offer it");
});

add_task(async function test_nothing_to_say() {
  await reset();
  await announce("skipped=1");
  await ZenBuildUpdates.check({ quiet: true });
  ok(!notice(), "The build the user went back from isn't announced");
  await reset();
  await answer("check", "error=unreachable", "message=x");
  await ZenBuildUpdates.check({ quiet: true });
  ok(!notice(), "Being offline isn't announced");
  is(ZenBuildUpdates.error, "unreachable", "The settings can tell");
  await reset();
  await answer("check", "newer=0");
  await ZenBuildUpdates.check({ quiet: true });
  ok(!notice(), "The newest build isn't announced");
  is(ZenBuildUpdates.phase, "newest");
});

// Each build is announced once per run, so these use builds of their own.
async function showNotice(build) {
  await reset();
  await announce(`build=${build}`);
  await ZenBuildUpdates.check({ quiet: true });
  await noticeSays("ready");
}

add_task(async function test_update_and_restart() {
  await showNotice("20270102030406");
  await answer(
    "prepare",
    "step=download",
    "step=unpack",
    "ready=20270102030406"
  );
  await answer("apply", "waiting=1");
  await forgetCalls();
  click(link("install"));
  await TestUtils.waitForCondition(
    async () => (await calls()).some(call => call.includes(" cancel")),
    "The page that kept the browser open called the update off"
  );
  const [prepare, apply, cancel] = await calls();
  is(
    prepare,
    `--porcelain prepare --from laptop:builds --profile ${PathUtils.profileDir}`
  );
  is(
    apply,
    `--porcelain apply --build 20270102030406 --pid ${Services.appinfo.processID}` +
      ` --profile ${PathUtils.profileDir} --local-profile ${PathUtils.localProfileDir}`
  );
  is(cancel, "--porcelain cancel");
  is(gQuits, 1, "The browser was to close once");
  await phase("available");
  ok(
    !Services.prefs.prefHasUserValue("zen.updates.builds.pending"),
    "Nothing is under way"
  );
  await noticeSays("ready");

  gMayQuit = false;
  await forgetCalls();
  click(link("install"));
  await phase("preparing");
  await phase("available");
  is((await calls()).length, 1, "A download that objects stops it earlier");
  is(gQuits, 1, "The browser wasn't to close");
  await noticeSays("ready");
  click(part(".zen-sidebar-notification-close-button"));
  await noticeGone();
});

add_task(async function test_progress_and_cancel() {
  await showNotice("20270102030407");
  const file = PathUtils.join(gFolder, "package");
  await IOUtils.writeUTF8(file, "x".repeat(420));
  await answer("prepare.before", "total=1000", `file=${file}`, "step=download");
  await answer("prepare.wait");
  await answer("prepare", "ready=20270102030407");
  click(link("install"));
  await noticeSays("downloading");
  is(ZenBuildUpdates.progress, 42, "The progress is known");
  ok(
    part(".zen-sidebar-notification-heading").textContent.includes("42"),
    "The progress is shown"
  );
  click(link("cancel"));
  await noticeSays("ready");
  is(ZenBuildUpdates.phase, "available");
  is(gQuits, 0, "The browser stays open");
  await IOUtils.remove(PathUtils.join(gFolder, "prepare.wait"));
  await IOUtils.remove(PathUtils.join(gFolder, "prepare.before"));
  click(link("later"));
  await noticeGone();
});

add_task(async function test_cancel_at_once() {
  await showNotice("20270102030499");
  await answer("prepare.wait");
  await answer("prepare", "ready=20270102030499");
  await forgetCalls();
  const start = ChromeUtils.now();
  const first = ZenBuildUpdates.install();
  ZenBuildUpdates.cancel();
  is(ZenBuildUpdates.phase, "available", "Called off before it has a process");
  const second = ZenBuildUpdates.install();
  await first;
  is(ZenBuildUpdates.phase, "preparing", "The next one goes on");
  ZenBuildUpdates.cancel();
  await second;
  Assert.less(ChromeUtils.now() - start, 20000, "Both were stopped");
  is(ZenBuildUpdates.phase, "available");
  ok(!(await calls()).some(call => call.includes(" apply")), "No swap");
  is(gQuits, 0, "The browser stays open");
  await IOUtils.remove(PathUtils.join(gFolder, "prepare.wait"));
  click(link("later"));
  await noticeGone();
});

add_task(async function test_failure() {
  await showNotice("20270102030408");
  await answer("prepare", "error=bad-hash", "message=x");
  click(link("install"));
  await noticeSays("failed");
  is(
    part(".zen-sidebar-notification-lines p").getAttribute("data-l10n-id"),
    "zen-build-update-error-damaged",
    "The reason is there"
  );
  const opened = BrowserTestUtils.domWindowOpenedAndLoaded(
    null,
    win => win.location.href == ZenSettings.windowURL
  );
  click(link("settings"));
  await opened;
  await noticeGone();
  await closeSettings();
});

add_task(async function test_failure_while_closed() {
  await reset();
  Services.prefs.setStringPref("zen.updates.builds.pending", "install");
  await answer(
    "status",
    "supported=1",
    "last-result=failed",
    "last-code=backup",
    `last-to-build=${kNewBuild}`
  );
  ZenBuildUpdates.start();
  await noticeSays("failed");
  is(
    part(".zen-sidebar-notification-lines p").getAttribute("data-l10n-id"),
    "zen-build-update-error-backup",
    "The reason is there"
  );
  ok(
    !Services.prefs.prefHasUserValue("zen.updates.builds.pending"),
    "It is said once"
  );
  ZenBuildUpdates.stop();
  await answer("status", "supported=1");
  ZenBuildUpdates.forget();
  await noticeGone();
});

add_task(async function test_collapsed_sidebar() {
  await SpecialPowers.pushPrefEnv({
    set: [["zen.view.sidebar-expanded", false]],
  });
  await reset();
  await announce("build=20270102030409");
  await ZenBuildUpdates.check({ quiet: true });
  const button = await TestUtils.waitForCondition(
    () => document.getElementById("zen-build-update-toast-button"),
    "A toast says it instead"
  );
  await TestUtils.waitForCondition(
    () =>
      BrowserTestUtils.isVisible(button.querySelector(".toolbarbutton-text")),
    "The button says what it does"
  );
  const opened = BrowserTestUtils.domWindowOpenedAndLoaded(
    null,
    win => win.location.href == ZenSettings.windowURL
  );
  button.doCommand();
  await opened;
  await closeSettings();
  gZenUIManager.hideToast("zen-build-update-toast");
  await SpecialPowers.popPrefEnv();
});

add_task(async function test_every_error_has_a_text() {
  const l10n = new Localization([
    "branding/brand.ftl",
    "browser/zen-build-updates.ftl",
  ]);
  const script = await IOUtils.readUTF8(kRealHelper);
  const codes = new Set(
    [...script.matchAll(/\bfail ([a-z-]+) /g)].map(match => match[1])
  );
  Assert.greater(codes.size, 20, "The codes were found");
  for (const code of [...codes, "interrupted", "system-package"]) {
    const id = ZenBuildUpdates.errorTextId(code);
    ok(await l10n.formatValue(id), `${code}: ${id}`);
  }
});
