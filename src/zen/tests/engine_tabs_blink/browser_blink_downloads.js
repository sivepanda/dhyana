/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Downloads of a Blink tab in Firefox's download list (ZenEngineDownloads).

const { Downloads } = ChromeUtils.importESModule(
  "resource://gre/modules/Downloads.sys.mjs"
);
const { DownloadIntegration } = ChromeUtils.importESModule(
  "resource://gre/modules/DownloadIntegration.sys.mjs"
);
const { sinon } = ChromeUtils.importESModule(
  "resource://testing-common/Sinon.sys.mjs"
);
const { MockFilePicker } = SpecialPowers;
const SERVER = BLINK_BASE + "blink_download.sjs";

let dir;

add_setup(async function () {
  await setupBlink();
  dir = await IOUtils.createUniqueDirectory(PathUtils.tempDir, "blink-dl");
  await SpecialPowers.pushPrefEnv({
    set: [
      ["browser.download.folderList", 2],
      ["browser.download.dir", dir],
      ["browser.download.useDownloadDir", true],
      ["browser.download.alwaysOpenPanel", false],
    ],
  });
  MockFilePicker.init();
  registerCleanupFunction(async () => {
    MockFilePicker.cleanup();
    for (let type of [Downloads.PUBLIC, Downloads.PRIVATE]) {
      let list = await Downloads.getList(type);
      for (let download of await list.getAll()) {
        await list.remove(download);
        await download.finalize(true);
      }
    }
    await IOUtils.remove(dir, { recursive: true });
  });
});

/** The next download added to a list. */
async function nextDownload(type = Downloads.PUBLIC) {
  let list = await Downloads.getList(type);
  let { promise, resolve } = Promise.withResolvers();
  let view = {
    onDownloadAdded(download) {
      if (view.ready) {
        list.removeView(view);
        resolve(download);
      }
    },
  };
  await list.addView(view);
  view.ready = true;
  return { promise };
}

async function startDownload(browser, action, type) {
  let next = await nextDownload(type);
  await runAction(browser, action);
  return next.promise;
}

const release = key => fetch(`${SERVER}?release=${key}`);

const halfWay = download =>
  TestUtils.waitForCondition(
    () => download.currentBytes >= 50000,
    "Half of the file is here",
    100,
    150
  );

async function checkFile(download, name, size) {
  Assert.ok(download.succeeded, `${name} finished`);
  Assert.equal(PathUtils.filename(download.target.path), name, "Its name");
  Assert.equal((await IOUtils.stat(download.target.path)).size, size, "Size");
  Assert.ok(
    !(await IOUtils.exists(download.target.partFilePath)),
    "No partial file is left"
  );
}

add_task(async function test_download() {
  if (!blinkAvailable()) {
    ok(true, "Blink isn't in this build");
    return;
  }
  let tab = await openBlinkTab(BLINK_UI);
  let browser = tab.linkedBrowser;
  let download = await startDownload(browser, "download name=a.bin&size=70000");
  await download.start();
  await checkFile(download, "a.bin", 70000);
  Assert.equal(download.saver.getSha256HashHex().length, 64, "Has a hash");
  Assert.ok(download.toSerializable(), "Finished downloads are remembered");

  download = await startDownload(browser, "download name=a.bin&size=10");
  await download.start();
  await checkFile(download, "a(1).bin", 10);

  download = await startDownload(browser, "blobDownload");
  await download.start();
  Assert.equal(
    await IOUtils.readUTF8(download.target.path),
    "from a blob",
    "A blob"
  );
  await removeTab(tab);
});

add_task(async function test_pause_resume_cancel() {
  if (!blinkAvailable()) {
    return;
  }
  let tab = await openBlinkTab(BLINK_UI);
  let browser = tab.linkedBrowser;
  let download = await startDownload(
    browser,
    "download name=p.bin&size=100000&hold=pause"
  );
  await halfWay(download);
  Assert.equal(download.totalBytes, 100000, "The size is known");
  Assert.equal(download.toSerializable(), null, "Not kept over a restart");

  await download.cancel();
  Assert.ok(download.canceled && download.hasPartialData, "Paused");
  await release("pause");
  let resumed = download.start();
  await resumed;
  await checkFile(download, "p.bin", 100000);

  download = await startDownload(
    browser,
    "download name=c.bin&size=100000&hold=cancel"
  );
  await halfWay(download);
  let { path, partFilePath } = download.target;
  await download.cancel();
  await download.removePartialData();
  Assert.ok(!(await IOUtils.exists(partFilePath)), "Canceled: no partial file");
  Assert.ok(!(await IOUtils.exists(path)), "Canceled: no placeholder");

  // Retrying starts over, with the tab's cookies.
  await release("cancel");
  await download.start();
  await checkFile(download, "c.bin", 100000);
  await removeTab(tab);
});

add_task(async function test_tab_closed() {
  if (!blinkAvailable()) {
    return;
  }
  let tab = await openBlinkTab(BLINK_UI);
  let download = await startDownload(
    tab.linkedBrowser,
    "download name=t.bin&size=100000&hold=closed"
  );
  await halfWay(download);
  await removeTab(tab);
  await release("closed");
  await download.start();
  await checkFile(download, "t.bin", 100000);
});

add_task(async function test_new_tab_for_download() {
  if (!blinkAvailable()) {
    return;
  }
  let tab = await openBlinkTab(BLINK_UI);
  let count = gBrowser.tabs.length;
  let download = await startDownload(
    tab.linkedBrowser,
    "download name=n.bin&size=50 _blank"
  );
  await download.start();
  await checkFile(download, "n.bin", 50);
  await TestUtils.waitForCondition(
    () => gBrowser.tabs.length === count,
    "The blank tab closed"
  );
  await removeTab(tab);
});

add_task(async function test_always_ask() {
  if (!blinkAvailable()) {
    return;
  }
  await SpecialPowers.pushPrefEnv({
    set: [["browser.download.useDownloadDir", false]],
  });
  let tab = await openBlinkTab(BLINK_UI);
  let browser = tab.linkedBrowser;
  let suggested;
  MockFilePicker.showCallback = picker => {
    suggested = picker.defaultString;
    MockFilePicker.setFiles([
      new FileUtils.File(PathUtils.join(dir, "chosen.bin")),
    ]);
    return MockFilePicker.returnOK;
  };
  let download = await startDownload(browser, "download name=q.bin&size=20");
  await download.start();
  Assert.equal(suggested, "q.bin", "The page's name is suggested");
  await checkFile(download, "chosen.bin", 20);

  let asked = Promise.withResolvers();
  MockFilePicker.showCallback = () => {
    asked.resolve();
    return MockFilePicker.returnCancel;
  };
  let list = await Downloads.getList(Downloads.PUBLIC);
  let before = (await list.getAll()).length;
  await runAction(browser, "download name=r.bin&size=20");
  await asked.promise;
  await TestUtils.waitForTick();
  Assert.equal((await list.getAll()).length, before, "Canceled: no download");
  await removeTab(tab);
  await SpecialPowers.popPrefEnv();
});

// Firefox asks its reputation service before a file gets its name. The service
// needs Google's lists, so the test gives the verdict.
add_task(async function test_malware_check() {
  if (!blinkAvailable()) {
    return;
  }
  let sandbox = sinon.createSandbox();
  registerCleanupFunction(() => sandbox.restore());
  let asked = [];
  sandbox
    .stub(DownloadIntegration, "shouldBlockForReputationCheck")
    .callsFake(async download => {
      asked.push({
        url: download.source.url,
        referrer: download.source.referrerInfo?.originalReferrer?.spec,
        size: download.currentBytes,
        hash: download.saver.getSha256Hash()?.length,
        signatures: Array.isArray(download.saver.getSignatureInfo()),
        written: (await IOUtils.stat(download.target.path)).size,
      });
      return {
        shouldBlock: true,
        verdict: Ci.nsIApplicationReputationService.VERDICT_DANGEROUS,
      };
    });
  sandbox.stub(DownloadIntegration, "shouldKeepBlockedData").returns(true);

  let tab = await openBlinkTab(BLINK_UI);
  let browser = tab.linkedBrowser;
  let blocked = async name => {
    let download = await startDownload(browser, `download name=${name}&size=50`);
    await TestUtils.waitForCondition(
      () => download.stopped && download.error,
      `${name} stopped`
    );
    Assert.ok(download.error.becauseBlockedByReputationCheck, "Blocked");
    Assert.equal(download.error.reputationCheckVerdict, "Malware", "Verdict");
    Assert.ok(download.hasBlockedData, "The user can still decide");
    Assert.equal(
      (await IOUtils.stat(download.target.path)).size,
      0,
      "Only an empty file has its name"
    );
    Assert.ok(download.toSerializable(), "It is remembered over a restart");
    return download;
  };

  let download = await blocked("kept.exe");
  Assert.equal(asked.length, 1, "Asked once");
  let { url, referrer, ...rest } = asked[0];
  Assert.ok(url.startsWith(SERVER), `The file's address: ${url}`);
  Assert.ok(referrer.startsWith(BLINK_UI), `The page's address: ${referrer}`);
  Assert.deepEqual(
    rest,
    { size: 50, hash: 32, signatures: true, written: 0 },
    "What the service needs, before the file is available"
  );
  await download.unblock();
  await checkFile(download, "kept.exe", 50);

  download = await blocked("deleted.exe");
  await download.confirmBlock();
  Assert.ok(!(await IOUtils.exists(download.target.partFilePath)), "Deleted");
  sandbox.restore();
  await removeTab(tab);
});
