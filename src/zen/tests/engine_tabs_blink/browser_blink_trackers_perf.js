/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// What checking for trackers costs: a page with 100 third-party scripts from 30
// hosts, none on a list, so everything is asked and nothing is saved. Prints
// "PERF" lines. Does nothing unless DHYANA_TRACKERS_PERF=1, or if the CEF
// can't check.
//
//   DHYANA_TRACKERS_PERF=1 DHYANA_TRACKER_LISTS=<profile cache>/safebrowsing \
//     dhyana-build test <tree> engine_tabs_blink/browser_blink_trackers_perf.js
//
// DHYANA_TRACKER_LISTS: the folder of a Zen or Firefox that has downloaded
// Mozilla's tracker lists. Only those lists are copied from it. Without it the
// numbers are for empty lists, which are too good.
// DHYANA_TRACKERS_PERF_LOADS: loads of each kind (default 30).
//
// How long each check took, as the host sees it, is in the host's log. Logging
// costs time too, so take that from a second run with DHYANA_CEF_HOST_LOG=1:
//
//   grep -oP 'tracker check \d+: allowed after \K[\d.]+' <log> | sort -n |
//     awk '{a[NR]=$1} END {print a[int(NR/2)+1], a[int(NR*.95)+1]}'
//
// Targets: the median load at most 50 ms or 5 % slower, whichever is more; 95 %
// of the checks under 5 ms while Gecko is idle.

ChromeUtils.defineESModuleGetters(this, {
  UrlClassifierTestUtils:
    "resource://testing-common/UrlClassifierTestUtils.sys.mjs",
  gZenEnginePrivacy: "resource:///modules/zen/enginetabs/ZenEnginePrivacy.sys.mjs",
});

const BLOCK_TRACKERS_PREF = "zen.engines.blink.block-trackers";
const LOADS = Number(Services.env.get("DHYANA_TRACKERS_PERF_LOADS")) || 30;

/** The lists the default settings of normal windows need. */
const LIST_NAMES = [
  "base-cryptomining-track-digest256",
  "base-fingerprinting-track-digest256",
  "google-trackwhite-digest256",
  "mozstd-trackwhite-digest256",
];

async function useLists() {
  let from = Services.env.get("DHYANA_TRACKER_LISTS");
  if (!from) {
    info("PERF without DHYANA_TRACKER_LISTS: the lists are empty");
    for (let name of LIST_NAMES.map(n => n.replace("digest256", "simple"))) {
      await UrlClassifierTestUtils.useTestDatabase({
        pref: `test.zen.${name}`,
        name,
        update: `n:1000\ni:${name}\nad:1\na:1:32:10\nnone.test/\n`,
      });
      registerCleanupFunction(() =>
        Services.prefs.clearUserPref(`test.zen.${name}`)
      );
    }
    let simple = (...names) => names.map(n => `${n}-simple`).join(",");
    return [
      ["cryptomining.blacklistTables", simple("base-cryptomining-track")],
      ["cryptomining.whitelistTables", simple("mozstd-trackwhite")],
      ["fingerprinting.blacklistTables", simple("base-fingerprinting-track")],
      [
        "fingerprinting.whitelistTables",
        simple("mozstd-trackwhite", "google-trackwhite"),
      ],
    ].map(([pref, value]) => [`urlclassifier.features.${pref}`, value]);
  }
  let to = PathUtils.join(
    Services.dirsvc.get("ProfLD", Ci.nsIFile).path,
    "safebrowsing"
  );
  await IOUtils.makeDirectory(to);
  for (let name of LIST_NAMES) {
    for (let end of [".sbstore", ".vlpset"]) {
      await IOUtils.copy(PathUtils.join(from, name + end), to);
    }
  }
  Cc["@mozilla.org/url-classifier/dbservice;1"]
    .getService(Ci.nsIUrlClassifierDBService)
    .reloadDatabase();
  return [];
}

async function loadOnce(browser, port) {
  let run = `?${Math.random()}`;
  browser.loadURI(`http://top.localhost:${port}/page${run}`);
  let ms;
  await TestUtils.waitForCondition(
    () => {
      try {
        let result = JSON.parse(browser.contentTitle);
        ms = result.run === run ? result.ms : undefined;
      } catch (e) {}
      return ms !== undefined;
    },
    "The page has loaded",
    50,
    600
  );
  return ms;
}

/** Keeps Gecko's main thread busy half of the time. */
function keepBusy() {
  let timer = setInterval(() => {
    let end = performance.now() + 16;
    while (performance.now() < end) {
      // busy
    }
  }, 32);
  return () => clearInterval(timer);
}

add_task(async function test_page_load() {
  if (Services.env.get("DHYANA_TRACKERS_PERF") !== "1") {
    ok(true, "Set DHYANA_TRACKERS_PERF=1 to measure");
    return;
  }
  await setupBlink();
  if (
    !blinkAvailable() ||
    !gZenEngineManager
      .getBackend("blink")
      .QueryInterface(Ci.nsIZenCefPrivacy).canCheckRequests
  ) {
    ok(true, "SKIPPED: no Blink, or its CEF can't check for trackers");
    return;
  }
  requestLongerTimeout(20);
  await SpecialPowers.pushPrefEnv({
    set: [...(await useLists()), [BLOCK_TRACKERS_PREF, true]],
  });
  await gZenEnginePrivacy.listsKnown();
  Assert.equal(gZenEngineManager.blockReason("blink"), null, "The lists are there");

  let server = await Subprocess.call({
    command: await Subprocess.pathSearch("python3"),
    arguments: ["-I", getTestFilePath("trackers_server.py")],
  });
  registerCleanupFunction(() => server.stdin.close());
  let port = Number((await server.stdout.readString()).trim());

  let tab = await openBlinkTab(BLINK_PAGE_1);
  let browser = tab.linkedBrowser;
  for (let i = 0; i < 3; i++) {
    await loadOnce(browser, port);
  }

  for (let busy of [false, true]) {
    let stop = busy ? keepBusy() : () => {};
    // Cold: the host has no verdicts. Warm: it has them all.
    for (let cold of [true, false]) {
      let times = { off: [], on: [] };
      for (let i = 0; i < LOADS * 2; i++) {
        let on = (i + (i >> 1)) % 2 === 1; // off, on, on, off, …
        // Only a change makes the host forget its verdicts, so make one.
        await SpecialPowers.pushPrefEnv({ set: [[BLOCK_TRACKERS_PREF, !on]] });
        // eslint-disable-next-line mozilla/no-arbitrary-setTimeout
        await new Promise(resolve => setTimeout(resolve, 300));
        await SpecialPowers.pushPrefEnv({ set: [[BLOCK_TRACKERS_PREF, on]] });
        if (!cold) {
          await loadOnce(browser, port);
        }
        // Setting the pref sent a policy; don't measure that.
        // eslint-disable-next-line mozilla/no-arbitrary-setTimeout
        await new Promise(resolve => setTimeout(resolve, 300));
        let before = gZenEnginePrivacy.stats.trackersChecked;
        times[on ? "on" : "off"].push(await loadOnce(browser, port));
        let asked = gZenEnginePrivacy.stats.trackersChecked - before;
        Assert.equal(asked, on && cold ? 100 : 0, "As many checks as expected");
        await SpecialPowers.popPrefEnv();
        await SpecialPowers.popPrefEnv();
      }
      let f = (list, p) => percentile(list, p).toFixed(1);
      let label = `trackers ${busy ? "busy" : "idle"} ${cold ? "cold" : "warm"}`;
      for (let [state, list] of Object.entries(times)) {
        info(`PERF ${label}: ${state} p50 ${f(list, 50)} p95 ${f(list, 95)} ms`);
      }
      let off = percentile(times.off, 50);
      let slower = percentile(times.on, 50) - off;
      info(
        `PERF ${label}: ${slower.toFixed(1)} ms slower ` +
          `(target: at most ${Math.max(50, off * 0.05).toFixed(1)})`
      );
    }
    stop();
  }
  await removeTab(tab);
});
