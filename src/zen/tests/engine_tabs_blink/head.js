/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

ChromeUtils.defineESModuleGetters(this, {
  gZenEngineRouter: "resource:///modules/zen/enginetabs/ZenEngineRouter.sys.mjs",
  gZenEngineManager:
    "resource:///modules/zen/enginetabs/ZenEngineManager.sys.mjs",
  gZenEngineUI: "resource:///modules/zen/enginetabs/ZenEngineUI.sys.mjs",
});

// CEF doesn't go through the mochitest proxy, so mochi.test and example.com
// don't resolve there. The test server also answers on 127.0.0.1:8888.
const BLINK_BASE =
  "http://127.0.0.1:8888/browser/zen/tests/engine_tabs_blink/";
const BLINK_PAGE_1 = BLINK_BASE + "blink_page1.html";
const BLINK_PAGE_2 = BLINK_BASE + "blink_page2.html";

/**
 * This folder on another site, http://localhost:<port>/. The mochitest server
 * refuses that name. Call it once per test file.
 */
function startOtherSite() {
  const { HttpServer } = ChromeUtils.importESModule(
    "resource://testing-common/httpd.sys.mjs"
  );
  let dir = getChromeDir(getResolvedURI(gTestPath));
  let server = new HttpServer();
  server.registerContentType("sjs", "sjs");
  server.registerDirectory("/", dir);
  server.start(-1);
  registerCleanupFunction(() => new Promise(done => server.stop(done)));
  return `http://localhost:${server.identity.primaryPort}/`;
}

// Real pages in a real engine: be patient on a loaded build machine.
requestLongerTimeout(3);

function blinkAvailable() {
  return gZenEngineManager.isAvailable("blink");
}

function blinkBackend() {
  return gZenEngineManager
    .getBackend("blink")
    .QueryInterface(Ci.nsIZenCefBackendTesting);
}

function surfaceOf(browser) {
  return browser.engineView?.QueryInterface(Ci.nsIZenEngineSurface);
}

async function setupBlink() {
  await gZenEngineRouter.ready;
  gZenEngineRouter.clearRules();
  registerCleanupFunction(async () => {
    gZenEngineRouter.clearRules();
    await gZenEngineRouter.flush();
    // Stops the host; nothing may outlive the test.
    gZenEngineManager.shutdown("blink");
    if (blinkAvailable()) {
      Assert.equal(blinkBackend().hostPid, 0, "dhanya-cef-host was stopped");
    }
  });
}

/**
 * Whether Chromium asks for permissions here. Without the CEF patch
 * cef-windowless-dialogs it refuses them all in a headless browser. Needs an
 * open Blink tab.
 */
async function blinkAsksForPermissions() {
  let { isHeadless } = Cc["@mozilla.org/gfx/info;1"].getService(Ci.nsIGfxInfo);
  let { windowlessDialogs } = await gZenEngineUI.features();
  if (isHeadless && !windowlessDialogs) {
    info("SKIPPED: this CEF never asks in a headless browser");
    return false;
  }
  return true;
}

/**
 * Closes a window with engine tabs. BrowserTestUtils.closeWindow() would wait
 * for a last message from each tab's content process; these have none.
 */
async function closeEngineWindow(win) {
  let closed = BrowserTestUtils.domWindowClosed(win);
  win.close();
  await closed;
}

/** Waits for the page's URL (and title, if given) in the engine tab. */
async function waitForPage(browser, url, title) {
  await TestUtils.waitForCondition(
    () =>
      browser.currentURI.spec === url &&
      !browser.isLoadingDocument &&
      (title === undefined || browser.contentTitle === title),
    `Blink tab shows ${url}${title === undefined ? "" : ` (“${title}”)`}`,
    100,
    300
  );
}

/** Opens a Blink tab and waits for its first painted frame. */
async function openBlinkTab(url) {
  let tab = gZenEngineRouter.openTab(window, url, "blink", {});
  Assert.ok(tab, "Opened a Blink tab");
  let browser = tab.linkedBrowser;
  Assert.equal(browser.localName, "zen-engine-browser", "Engine browser");
  let painted = BrowserTestUtils.waitForEvent(browser, "ZenEngineFirstPaint");
  gBrowser.selectedTab = tab;
  await painted;
  return tab;
}

/** Device-px width of the frames shown, from the canvas or the video. */
function frameWidth(browser) {
  return placeholderOf(browser).hasAttribute("gpu-frames")
    ? browser.querySelector(".zen-engine-video").videoWidth
    : browser.querySelector(".zen-engine-surface").width;
}

/** The colour at a point of the frame shown in the tab (CSS px). */
function framePixel(browser, x, y) {
  if (placeholderOf(browser).hasAttribute("gpu-frames")) {
    // Shown through the video's ImageContainer: read what is painted.
    let video = browser.querySelector(".zen-engine-video");
    Assert.ok(!video.hidden, "The frame video is shown");
    let rect = browser.getBoundingClientRect();
    let copy = document.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
    copy.width = copy.height = 1;
    let ctx = copy.getContext("2d");
    ctx.drawWindow(window, rect.left + x, rect.top + y, 1, 1, "rgb(255,0,255)");
    let [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    return { r, g, b, a };
  }
  let canvas = browser.querySelector(".zen-engine-surface");
  Assert.ok(canvas && !canvas.hidden, "The frame canvas is shown");
  Assert.greater(canvas.width, 0, "The frame canvas has a size");
  let scale = canvas.width / canvas.getBoundingClientRect().width;
  let copy = document.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
  copy.width = canvas.width;
  copy.height = canvas.height;
  let ctx = copy.getContext("2d");
  ctx.drawImage(canvas, 0, 0);
  let [r, g, b, a] = ctx.getImageData(
    Math.floor(x * scale),
    Math.floor(y * scale),
    1,
    1
  ).data;
  return { r, g, b, a };
}

/** Waits until the frame shows about the colour [r, g, b] at (x, y). */
async function waitForPixel(browser, x, y, [r, g, b], what) {
  let last;
  await TestUtils.waitForCondition(
    () => {
      last = framePixel(browser, x, y);
      return (
        Math.abs(last.r - r) <= 8 &&
        Math.abs(last.g - g) <= 8 &&
        Math.abs(last.b - b) <= 8
      );
    },
    what,
    100,
    100
  ).catch(e => {
    info(`Last pixel at ${x},${y}: ${JSON.stringify(last)}`);
    throw e;
  });
}

/** With DHANYA_BLINK_FRAME_DIR set, saves the shown frame there as PNG. */
async function maybeSaveFrame(browser, name) {
  let dir = Services.env.get("DHANYA_BLINK_FRAME_DIR");
  if (!dir) {
    return;
  }
  let canvas = browser.querySelector(".zen-engine-surface");
  let copy = document.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
  copy.width = canvas.width;
  copy.height = canvas.height;
  copy.getContext("2d").drawImage(canvas, 0, 0);
  let blob = await new Promise(resolve => copy.toBlob(resolve, "image/png"));
  let path = PathUtils.join(dir, `${name}.png`);
  await IOUtils.write(path, new Uint8Array(await blob.arrayBuffer()));
  info(`Saved the frame to ${path}`);
}

function placeholderOf(browser) {
  return browser.querySelector(".zen-engine-placeholder");
}

async function removeTab(tab) {
  if (!tab?.isConnected) {
    return;
  }
  let closed = BrowserTestUtils.waitForEvent(tab, "TabClose");
  gBrowser.removeTab(tab);
  await closed;
}

// Browser UI (blink_ui.html): the page runs the action its #hash names when it
// is clicked, or at once for "#now:action", and puts the result in its title.
// ---------

const BLINK_UI = BLINK_BASE + "blink_ui.html";

/** Loads blink_ui.html for an action, without running it yet. */
async function loadAction(browser, action) {
  let url = `${BLINK_UI}?${Math.random()}#${encodeURIComponent(action)}`;
  browser.loadURI(url);
  await waitForPage(browser, url, action.startsWith("now:") ? undefined : "ready");
}

function clickPage(browser, x = 20, y = 20) {
  EventUtils.synthesizeMouse(placeholderOf(browser), x, y, {}, window);
}

/** Loads the page for an action and clicks it, a user gesture for the page. */
async function runAction(browser, action) {
  await loadAction(browser, action);
  clickPage(browser);
}

async function waitForTitle(browser, title, what = `the page says “${title}”`) {
  await TestUtils.waitForCondition(
    () =>
      title instanceof RegExp
        ? title.test(browser.contentTitle)
        : browser.contentTitle === title,
    what,
    100,
    150
  ).catch(e => {
    info(`Last title: ${browser.contentTitle}`);
    throw e;
  });
}

/** Waits for the tab's modal dialog; returns its document. */
async function waitForTabDialog(browser) {
  let doc;
  await TestUtils.waitForCondition(
    () => {
      let manager = gBrowser.getTabDialogBox(browser).getContentDialogManager();
      let dialog = manager._dialogs.find(d => !d._isClosing);
      doc = dialog?._frame?.contentDocument;
      return doc?.getElementById("commonDialog") && dialog._openedURL
        ? doc.defaultView.Dialog?.args
        : false;
    },
    "A dialog opened in the tab",
    100,
    150
  );
  // The accept button is held back for a moment against accidental clicks.
  await TestUtils.waitForCondition(
    () => !doc.getElementById("commonDialog").getButton("accept").disabled,
    "The dialog takes input"
  );
  return doc;
}

function hasTabDialog(browser) {
  return gBrowser
    .getTabDialogBox(browser)
    .getContentDialogManager()
    ._dialogs.some(d => !d._isClosing);
}

async function answerTabDialog(browser, accept = true) {
  let doc = await waitForTabDialog(browser);
  let dialog = doc.getElementById("commonDialog");
  if (accept) {
    dialog.acceptDialog();
  } else {
    dialog.cancelDialog();
  }
  await TestUtils.waitForCondition(
    () => !doc.defaultView || doc.defaultView.closed || !hasTabDialog(browser),
    "The dialog closed"
  ).catch(() => {});
}

// Measuring (browser_blink_perf.js, browser_gecko_scroll_perf.js)
// ---------

const { Subprocess } = ChromeUtils.importESModule(
  "resource://gre/modules/Subprocess.sys.mjs"
);

/** Runs a shell command, returns its stdout. */
async function sh(command) {
  let proc = await Subprocess.call({
    command: "/bin/sh",
    arguments: ["-c", command],
  });
  let out = "";
  let chunk;
  while ((chunk = await proc.stdout.readString())) {
    out += chunk;
  }
  await proc.wait();
  return out;
}

/**
 * CPU ms of the host and everything it started (CEF's GPU, renderer, …
 * processes): utime + stime from /proc, 100 Hz ticks.
 */
async function hostCpuMs(hostPid) {
  if (!hostPid) {
    return 0;
  }
  let out = await sh("cat /proc/[0-9]*/stat 2>/dev/null");
  let procs = new Map();
  for (let line of out.split("\n")) {
    let close = line.lastIndexOf(")");
    if (close < 0) {
      continue;
    }
    let pid = line.slice(0, line.indexOf(" "));
    let fields = line.slice(close + 2).split(" ");
    procs.set(pid, {
      ppid: fields[1],
      ms: (Number(fields[11]) + Number(fields[12])) * 10,
    });
  }
  let tree = new Set([String(hostPid)]);
  for (let grew = true; grew; ) {
    grew = false;
    for (let [pid, { ppid }] of procs) {
      if (tree.has(ppid) && !tree.has(pid)) {
        tree.add(pid);
        grew = true;
      }
    }
  }
  let ms = 0;
  for (let pid of tree) {
    ms += procs.get(pid)?.ms || 0;
  }
  return ms;
}

/** CPU ms of Gecko's parent process and of some of its threads. */
async function geckoCpuMs() {
  let info = await ChromeUtils.requestProcInfo();
  let pid = Services.appinfo.processID;
  let out = {
    gecko: info.cpuTime / 1e6,
    main: 0,
    io: 0,
    renderer: 0,
    // Content, GPU, … processes (they draw Gecko tabs).
    children: info.children.reduce((sum, c) => sum + c.cpuTime / 1e6, 0),
  };
  for (let t of info.threads) {
    let ms = t.cpuTime / 1e6;
    if (t.tid === pid) {
      out.main += ms;
    } else if (t.name === "ZenCefHostIO") {
      out.io += ms;
    } else if (/^(Renderer|WRRenderBackend|WRSceneBuilder|WRWorker)/.test(t.name)) {
      out.renderer += ms;
    }
  }
  return out;
}

async function cpuSnapshot(hostPid) {
  return { ...(await geckoCpuMs()), host: await hostCpuMs(hostPid) };
}

function percentile(values, p) {
  if (!values.length) {
    return 0;
  }
  let sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

function report(label, stats, cpu, seconds) {
  let f = n => n.toFixed(2);
  let lat = stats.latencyMs;
  info(
    `PERF ${label}: ${stats.frames} frames in ${seconds}s ` +
      `(${f(stats.frames / seconds)} fps), superseded ${stats.superseded}`
  );
  info(
    `PERF ${label}: copy avg ${f(stats.copyMs.avg)} max ${f(stats.copyMs.max)} ms | ` +
      `deliver avg ${f(stats.deliverMs.avg)} max ${f(stats.deliverMs.max)} ms | ` +
      `present avg ${f(stats.presentMs.avg)} max ${f(stats.presentMs.max)} ms`
  );
  info(
    `PERF ${label}: input->frame p50 ${f(percentile(lat, 50))} ` +
      `p90 ${f(percentile(lat, 90))} p99 ${f(percentile(lat, 99))} ms (${lat.length} samples)`
  );
  info(
    `PERF ${label}: CPU ms/s: gecko ${f(cpu.gecko / seconds)} ` +
      `main ${f(cpu.main / seconds)} io ${f(cpu.io / seconds)} ` +
      `webrender ${f(cpu.renderer / seconds)} ` +
      `gecko-children ${f(cpu.children / seconds)} ` +
      `host+children ${f(cpu.host / seconds)}`
  );
}

function diff(a, b) {
  let out = {};
  for (let k of Object.keys(a)) {
    out[k] = b[k] - a[k];
  }
  return out;
}
