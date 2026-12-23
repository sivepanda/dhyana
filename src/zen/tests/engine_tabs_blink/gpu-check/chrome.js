/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Runs in the browser window (chrome privileges), sent by run.mjs over
// WebDriver BiDi. Defines globalThis.__dhanyaCheck; run.mjs calls its
// functions and gets JSON back. Mirrors browser_blink_perf.js and
// browser_gecko_scroll_perf.js, without mochitest.

(() => {
  // Absent from a stock Zen, which the Gecko-tab runs also compare against.
  let gZenEngineRouter, gZenEngineManager;
  try {
    ({ gZenEngineRouter } = ChromeUtils.importESModule(
      "resource:///modules/zen/enginetabs/ZenEngineRouter.sys.mjs"
    ));
    ({ gZenEngineManager } = ChromeUtils.importESModule(
      "resource:///modules/zen/enginetabs/ZenEngineManager.sys.mjs"
    ));
  } catch {}
  const { Subprocess } = ChromeUtils.importESModule(
    "resource://gre/modules/Subprocess.sys.mjs"
  );

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  async function waitFor(cond, what, ms = 15000) {
    let end = Date.now() + ms;
    while (Date.now() < end) {
      if (await cond()) {
        return;
      }
      await sleep(50);
    }
    throw new Error(`Timed out: ${what}`);
  }

  async function sh(command) {
    let proc = await Subprocess.call({ command: "/bin/sh", arguments: ["-c", command] });
    let out = "";
    let chunk;
    while ((chunk = await proc.stdout.readString())) {
      out += chunk;
    }
    await proc.wait();
    return out;
  }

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
      let f = line.slice(close + 2).split(" ");
      procs.set(pid, { ppid: f[1], ms: (Number(f[11]) + Number(f[12])) * 10 });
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

  async function cpu(hostPid) {
    let info = await ChromeUtils.requestProcInfo();
    let pid = Services.appinfo.processID;
    let out = {
      gecko: info.cpuTime / 1e6,
      main: 0,
      webrender: 0,
      children: info.children.reduce((s, c) => s + c.cpuTime / 1e6, 0),
      host: await hostCpuMs(hostPid),
    };
    for (let t of info.threads) {
      if (t.tid === pid) {
        out.main += t.cpuTime / 1e6;
      } else if (/^(Renderer|WRRenderBackend|WRSceneBuilder|WRWorker)/.test(t.name)) {
        out.webrender += t.cpuTime / 1e6;
      }
    }
    return out;
  }

  function perSecond(a, b, seconds) {
    let out = {};
    for (let k of Object.keys(a)) {
      out[k] = Math.round((b[k] - a[k]) / seconds);
    }
    return out;
  }

  function percentiles(values) {
    let s = [...values].sort((a, b) => a - b);
    let p = q => (s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : 0);
    let r = n => Math.round(n * 100) / 100;
    return { p50: r(p(0.5)), p90: r(p(0.9)), p99: r(p(0.99)), n: s.length };
  }

  function backend() {
    return gZenEngineManager.getBackend("blink").QueryInterface(Ci.nsIZenCefBackendTesting);
  }

  function gfxInfo() {
    let gi = Cc["@mozilla.org/gfx/info;1"].getService(Ci.nsIGfxInfo);
    // Status of each gfx feature, from about:support's feature log.
    let features = {};
    try {
      for (let f of gi.getFeatureLog()?.features || []) {
        let last = f.log?.[f.log.length - 1];
        features[f.name] = `${f.status}${last?.message ? ` (${last.message})` : ""}`;
      }
    } catch (e) {
      features.error = String(e);
    }
    let compositor = "?";
    try {
      compositor = window.windowUtils.layerManagerType;
    } catch {}
    return {
      compositor,
      wayland: !!Services.env.get("WAYLAND_DISPLAY"),
      gpuProcess: Services.prefs.getBoolPref("layers.gpu-process.enabled", false),
      features,
    };
  }

  async function scroll(target, seconds) {
    let rect = target.getBoundingClientRect();
    let x = rect.left + rect.width / 2;
    let y = rect.top + rect.height / 2;
    let end = Date.now() + seconds * 1000;
    let direction = 1;
    let sent = 0;
    while (Date.now() < end) {
      window.windowUtils.sendWheelEvent(x, y, 0, 40 * direction, 0, WheelEvent.DOM_DELTA_PIXEL, 0, 0, 0, 0);
      if (++sent % 150 === 0) {
        direction = -direction;
      }
      await sleep(16);
    }
    await sleep(200);
    return sent;
  }

  /** The colour drawn at a point of an element (CSS px of the element). */
  function pixel(el, x, y) {
    let rect = el.getBoundingClientRect();
    let c = document.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
    c.width = c.height = 1;
    let ctx = c.getContext("2d");
    ctx.drawWindow(window, rect.left + x, rect.top + y, 1, 1, "rgb(255,0,255)");
    let [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    return { r, g, b };
  }

  /**
   * Fresh profiles show a first-run feature callout whose heading Zen
   * animates forever (zen-text-gradient), which repaints the whole window
   * every tick. Close it so it doesn't skew the numbers.
   */
  function closeCallouts() {
    for (let el of document.querySelectorAll("#feature-callout")) {
      el.remove();
    }
  }

  /**
   * Moves this window to a hidden Hyprland workspace (the user's view does
   * not switch) for aMs, so nothing composites it and the dmabuf ring fills
   * up, then back. Frames must resume by themselves.
   */
  async function hideAndReturn(surface, aMs) {
    let pid = Services.appinfo.processID;
    let clients = JSON.parse((await sh("hyprctl -j clients")) || "[]");
    let me = clients.find(c => c.pid === pid);
    if (!me) {
      return { skipped: "no Hyprland window for this pid" };
    }
    let home = me.workspace?.name;
    await sh(`hyprctl dispatch movetoworkspacesilent special:dhanyacheck,address:${me.address}`);
    surface.resetFrameStats();
    await sleep(aMs);
    let whileHidden = surface.frameStats;
    await sh(`hyprctl dispatch movetoworkspacesilent ${home},address:${me.address}`);
    surface.resetFrameStats();
    let t0 = Date.now();
    await waitFor(() => surface.frameStats.frames > 5, "frames resume", 5000).catch(() => {});
    return {
      hiddenMs: aMs,
      framesWhileHidden: whileHidden.frames,
      slotsHeldWhileHidden: whileHidden.maxSlotsHeld,
      resumedAfterMs: surface.frameStats.frames > 5 ? Date.now() - t0 : null,
    };
  }

  /**
   * Hides the Blink tab behind a Gecko tab for 1.5 s (the host frees its
   * frame buffers while hidden) and switches back: the frame must show at
   * once (no flash of the placeholder) and frames must resume.
   */
  async function tabAwayAndBack(tab, browser, surface, placeholder) {
    let other = gBrowser.addTab("about:blank", {
      triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
    });
    gBrowser.selectedTab = other;
    await sleep(1500);
    gBrowser.selectedTab = tab;
    surface.resetFrameStats();
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    let pixelOnReturn = pixel(placeholder, 8, 8);
    let t0 = Date.now();
    await waitFor(() => surface.frameStats.frames > 5, "frames resume", 5000).catch(() => {});
    gBrowser.removeTab(other);
    return {
      pixelOnReturn,
      resumedAfterMs: surface.frameStats.frames > 5 ? Date.now() - t0 : null,
    };
  }

  /**
   * Withholds GPU frame releases for 3 s, so the dmabuf ring fills up and
   * the host stops painting: the stall watchdog must step in (once logged),
   * frames must keep coming, and must stay normal once released.
   */
  async function stallAndRecover(surface) {
    surface.resetFrameStats();
    surface.withholdFrameReleasesForTesting(true);
    await sleep(3000);
    let during = surface.frameStats;
    surface.withholdFrameReleasesForTesting(false);
    surface.resetFrameStats();
    await sleep(1500);
    let after = surface.frameStats;
    return {
      framesWhileWithheld: during.frames,
      slotsHeldWhileWithheld: during.maxSlotsHeld,
      recoveriesWhileWithheld: during.stallRecoveries,
      framesAfter: after.frames,
      recoveriesAfter: after.stallRecoveries,
    };
  }

  globalThis.__dhanyaCheck = {
    info: () => gfxInfo(),

    /** The test window as Hyprland sees it (is it on screen, focused?). */
    async windowState() {
      try {
        let pid = Services.appinfo.processID;
        let me = JSON.parse((await sh("hyprctl -j clients")) || "[]").find(c => c.pid === pid);
        let active = JSON.parse((await sh("hyprctl -j activeworkspace")) || "{}");
        let focused = JSON.parse((await sh("hyprctl -j activewindow")) || "{}");
        if (!me) {
          return { hyprland: false };
        }
        return {
          workspace: me.workspace?.name,
          activeWorkspace: active.name,
          onActiveWorkspace: me.workspace?.id === active.id,
          focused: focused.address === me.address,
          floating: me.floating,
          size: me.size,
        };
      } catch (e) {
        return { error: String(e) };
      }
    },

    async blink(url, seconds, profilePath, { title = "Blink long", input = true, hide = 0 } = {}) {
      await gZenEngineRouter.ready;
      let tab = gZenEngineRouter.openTab(window, url, "blink", {});
      let browser = tab.linkedBrowser;
      let painted = new Promise(r => browser.addEventListener("ZenEngineFirstPaint", r, { once: true }));
      gBrowser.selectedTab = tab;
      await painted;
      await waitFor(() => !browser.isLoadingDocument && browser.contentTitle === title, "the page loads");
      let surface = browser.engineView.QueryInterface(Ci.nsIZenEngineSurface);
      let placeholder = browser.querySelector(".zen-engine-placeholder");
      // The dark first frame seen once on 12-19: the first frame shown must
      // already be the page (all test pages have a light top-left corner).
      await sleep(150);
      let firstFramePixel = pixel(placeholder, 8, 8);
      await sleep(850);
      let hidden = null;
      if (hide === "stall") {
        hidden = await stallAndRecover(surface);
      } else if (hide === "tab") {
        hidden = await tabAwayAndBack(tab, browser, surface, placeholder);
      } else if (hide) {
        hidden = await hideAndReturn(surface, hide);
      }
      let hostPid = backend().hostPid;
      closeCallouts();
      surface.resetFrameStats();
      if (profilePath) {
        // Main thread only, 1 ms, JS and native stacks, scroll window only.
        Services.profiler.StartProfiler(1 << 24, 1, ["js", "stackwalk", "cpu"], ["GeckoMain"]);
      }
      let c0 = await cpu(hostPid);
      let sent = input ? await scroll(placeholder, seconds) : (await sleep(seconds * 1000), 0);
      if (profilePath) {
        let profile = await Services.profiler.getProfileDataAsync();
        Services.profiler.StopProfiler();
        await IOUtils.writeJSON(profilePath, profile);
      }
      let stats = surface.frameStats;
      let usage = perSecond(c0, await cpu(hostPid), seconds);
      // Animations running in the browser UI (each repaints it every tick).
      let animations = document
        .getAnimations({ subtree: true })
        .filter(a => a.playState !== "finished" && a.playState !== "idle")
        .map(a => {
          let el = a.effect?.target;
          let desc = el ? `${el.localName}${el.id ? "#" + el.id : ""}${el.classList?.length ? "." + [...el.classList].join(".") : ""}` : "?";
          let pseudo = a.effect?.pseudoElement || "";
          return `${a.animationName || a.transitionProperty || a.constructor.name} on ${desc}${pseudo} (${a.playState})`;
        });
      let result = {
        frames: stats.frames,
        fps: Math.round((stats.frames / seconds) * 10) / 10,
        dmabufFrames: stats.dmabufFrames,
        vsyncFrames: stats.vsyncFrames,
        forcedAcks: stats.forcedAcks,
        maxSlotsHeld: stats.maxSlotsHeld,
        releaseMs: stats.releaseMs,
        askedForDmabufs: stats.sharedFrames,
        gpuFramesShown: placeholder.hasAttribute("gpu-frames"),
        superseded: stats.superseded,
        copyMs: stats.copyMs,
        presentMs: stats.presentMs,
        inputToFrameMs: percentiles(stats.latencyMs),
        cpuMsPerSecond: usage,
        wheelEvents: sent,
        // The page sets its title on scrollend, a moment after the last wheel.
        scrolled: !input || (await waitFor(() => browser.contentTitle.startsWith("scrolled:"), "scrollend", 2000)
          .then(() => true, () => false)),
        marginPixel: pixel(placeholder, 8, 8),
        firstFramePixel,
        hidden,
        stallRecoveries: stats.stallRecoveries,
        animations,
      };
      gBrowser.removeTab(tab);
      await sleep(500);
      gZenEngineManager.shutdown("blink");
      return result;
    },

    async geckoOpen(url) {
      let tab = gBrowser.addTab(url, {
        triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
      });
      gBrowser.selectedTab = tab;
      await waitFor(
        () => tab.linkedBrowser.currentURI?.spec === url && !tab.linkedBrowser.isLoadingDocument,
        "the Gecko tab loads"
      );
      await sleep(1000);
      return tab.linkedBrowser.localName;
    },

    async geckoScroll(seconds) {
      closeCallouts();
      let browser = gBrowser.selectedBrowser;
      let c0 = await cpu(0);
      let sent = await scroll(browser, seconds);
      return { wheelEvents: sent, cpuMsPerSecond: perSecond(c0, await cpu(0), seconds) };
    },

    geckoClose() {
      gBrowser.removeTab(gBrowser.selectedTab);
    },

    percentiles,
  };
  return "ready";
})();
