/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Checks Blink tabs' zero-copy frame path in a packaged build, on a desktop
// with a GPU, and compares scrolling with a Gecko tab. No mach, no
// installs: Node drives the browser over WebDriver BiDi and serves the
// test pages itself.
//
//   node src/zen/tests/engine_tabs_blink/gpu-check/run.mjs <dir with zen>
//        [--seconds 4] [--only name,name] [--out /tmp/dhyana-gpu-check]
//
// Each run starts the browser with a fresh profile (a window opens; leave
// it alone), scrolls a long page for a few seconds, and quits. Logs and
// results.json go to --out.

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGES = path.resolve(HERE, "..");

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  let i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : dflt;
};
const appDir = args.find(a => !a.startsWith("--") && !args[args.indexOf(a) - 1]?.startsWith("--"));
if (!appDir) {
  console.error("usage: node run.mjs <dir with the zen binary> [--seconds N] [--only a,b] [--out DIR]");
  process.exit(2);
}
const BINARY = fs.existsSync(path.join(appDir, "zen", "zen"))
  ? path.join(appDir, "zen", "zen")
  : path.join(appDir, "zen");
const SECONDS = Number(opt("seconds", "4"));
const OUT = opt("out", "/tmp/dhyana-gpu-check");
const ONLY = opt("only", "")?.split(",").filter(Boolean);
// --profile: Gecko profiler on the main thread during the scroll (Blink runs).
const PROFILE = args.includes("--profile");
fs.mkdirSync(OUT, { recursive: true });

const BASE_PREFS = {
  "zen.welcome-screen.seen": true,
  "zen.engines.idle-shutdown-seconds": -1,
  "browser.shell.checkDefaultBrowser": false,
  "browser.aboutwelcome.enabled": false,
  "browser.startup.page": 0,
  "browser.sessionstore.resume_from_crash": false,
  "gfx.webrender.debug.surface-promotion-logging": true,
};
// zen.engines.blink.gpu-frames: 0 never, 1 always, 2 (default) where tested.
const GPU_FRAMES = { "zen.engines.blink.gpu-frames": 1 };
const CPU_FRAMES = { "zen.engines.blink.gpu-frames": 0 };
const AUTO = {};
const NATIVE = { "gfx.webrender.compositor.force-enabled": true };
const GPU_PROCESS = { "layers.gpu-process.enabled": true };

const RUNS = [
  { name: "gecko", kind: "gecko", prefs: {} },
  { name: "gecko-cpu-frames", kind: "gecko", prefs: CPU_FRAMES },
  { name: "blink-shm", kind: "blink", prefs: CPU_FRAMES },
  // The default: must pick dmabuf frames on a tested setup.
  { name: "blink-dmabuf", kind: "blink", prefs: AUTO },
  { name: "blink-stall", kind: "blink", page: "blink_anim.html", title: "Blink anim", input: false,
    hide: "stall", prefs: AUTO },
  { name: "blink-tabswitch", kind: "blink", page: "blink_anim.html", title: "Blink anim", input: false,
    hide: "tab", prefs: AUTO },
  { name: "blink-tabswitch-shm", kind: "blink", page: "blink_anim.html", title: "Blink anim", input: false,
    hide: "tab", prefs: CPU_FRAMES },
  { name: "blink-hidden", kind: "blink", page: "blink_anim.html", title: "Blink anim", input: false,
    hide: 2000, prefs: AUTO },
  { name: "blink-static-dmabuf", kind: "blink", page: "blink_page1.html", title: "Blink one", input: false, prefs: GPU_FRAMES },
  { name: "blink-spinner-shm", kind: "blink", page: "blink_anim.html", title: "Blink anim", input: false, prefs: CPU_FRAMES },
  { name: "blink-spinner-dmabuf", kind: "blink", page: "blink_anim.html", title: "Blink anim", input: false, prefs: AUTO },
  { name: "blink-linear", kind: "blink", prefs: GPU_FRAMES,
    env: { DHYANA_CEF_DMABUF_LINEAR: "1" }, onlyIfDmabufFailed: true },
  { name: "gecko-native", kind: "gecko", prefs: NATIVE },
  { name: "blink-native", kind: "blink", prefs: { ...AUTO, ...NATIVE } },
  { name: "gecko-gpu-process", kind: "gecko", prefs: GPU_PROCESS },
  { name: "blink-gpu-process", kind: "blink", prefs: { ...AUTO, ...GPU_PROCESS } },
];

// The test pages, from this directory's parent.
function serve() {
  return new Promise(resolve => {
    let server = http.createServer((req, res) => {
      let file = path.join(PAGES, path.normalize(decodeURIComponent(req.url.split("?")[0])));
      if (!file.startsWith(PAGES) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      fs.createReadStream(file).pipe(res);
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

class Bidi {
  #ws;
  #id = 0;
  #pending = new Map();
  static async connect(url) {
    let b = new Bidi();
    b.#ws = new WebSocket(url);
    await new Promise((res, rej) => {
      b.#ws.onopen = res;
      b.#ws.onerror = () => rej(new Error(`can't connect to ${url}`));
    });
    // The browser died (or quit): fail what's still waiting.
    b.#ws.onclose = () => {
      for (let p of b.#pending.values()) {
        p.rej(new Error("the browser closed the connection (crashed?)"));
      }
      b.#pending.clear();
    };
    b.#ws.onmessage = e => {
      let msg = JSON.parse(e.data);
      let p = b.#pending.get(msg.id);
      if (!p) {
        return;
      }
      b.#pending.delete(msg.id);
      msg.type === "error" ? p.rej(new Error(`${msg.error}: ${msg.message}`)) : p.res(msg.result);
    };
    return b;
  }
  send(method, params = {}) {
    let id = ++this.#id;
    this.#ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => this.#pending.set(id, { res, rej }));
  }
  async evaluate(context, expression) {
    let r = await this.send("script.evaluate", {
      expression,
      target: { context },
      awaitPromise: true,
      resultOwnership: "none",
    });
    if (r.type === "exception") {
      throw new Error(`script: ${r.exceptionDetails?.text}`);
    }
    return r.result?.value;
  }
  close() {
    this.#ws.close();
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function launch(run) {
  let profile = fs.mkdtempSync(path.join(OUT, `profile-${run.name}-`));
  let prefs = { ...BASE_PREFS, ...run.prefs };
  fs.writeFileSync(
    path.join(profile, "user.js"),
    Object.entries(prefs).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join("\n")
  );
  let logPath = path.join(OUT, `${run.name}.log`);
  let log = fs.createWriteStream(logPath);
  let child = spawn(
    BINARY,
    ["-no-remote", "-profile", profile, "--remote-debugging-port=0", "--remote-allow-system-access"],
    {
      env: {
        ...process.env,
        ...run.env,
        MOZ_LOG: "ZenCefHost:5,WidgetCompositor:4,webrender::tile_cache:3" +
          (process.env.DHYANA_CHECK_MOZ_LOG ? `,${process.env.DHYANA_CHECK_MOZ_LOG}` : ""),
        MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  let url = new Promise((resolve, reject) => {
    let buf = "";
    let onData = d => {
      log.write(d);
      buf += d;
      let m = buf.match(/WebDriver BiDi listening on (ws:\/\/[^\s]+)/);
      if (m) {
        resolve(m[1]);
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", code => reject(new Error(`browser exited (${code}) before BiDi started`)));
    setTimeout(() => reject(new Error("BiDi didn't start in 60 s")), 60000);
  });
  return { child, url: await url, logPath, log, profile };
}

async function chromeContext(bidi) {
  for (let i = 0; i < 200; i++) {
    let tree = await bidi.send("browsingContext.getTree", { "moz:scope": "chrome" });
    let ctx = tree.contexts.find(c => c.url.startsWith("chrome://browser/content/browser.xhtml"));
    if (ctx) {
      let ready = await bidi
        .evaluate(ctx.context, "typeof gBrowserInit != 'undefined' && gBrowserInit.delayedStartupFinished")
        .catch(() => false);
      if (ready) {
        return ctx.context;
      }
    }
    await sleep(100);
  }
  throw new Error("no browser window");
}

async function contentContext(bidi, url) {
  for (let i = 0; i < 100; i++) {
    let tree = await bidi.send("browsingContext.getTree", {});
    let ctx = tree.contexts.find(c => c.url === url);
    if (ctx) {
      return ctx.context;
    }
    await sleep(100);
  }
  throw new Error(`no content context for ${url}`);
}

const RECORDER = `(() => {
  window.__perf = { wheels: [], frames: [] };
  addEventListener("wheel", e => __perf.wheels.push(e.timeStamp), { passive: true });
  let tick = t => { __perf.frames.push([t, scrollY]); requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
  return "ok";
})()`;

function geckoTimes({ wheels, frames }) {
  let intervals = [];
  for (let i = 1; i < frames.length; i++) {
    intervals.push(frames[i][0] - frames[i - 1][0]);
  }
  let latency = [];
  for (let t of wheels) {
    let i = frames.findIndex(([ft]) => ft >= t);
    if (i < 1) {
      continue;
    }
    let before = frames[i - 1][1];
    let j = frames.findIndex(([ft, y], k) => k >= i && y !== before);
    if (j >= 0) {
      latency.push(frames[j][0] - t);
    }
  }
  return { frames: frames.length, intervals, latency };
}

function percentiles(values) {
  let s = [...values].sort((a, b) => a - b);
  let p = q => (s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : 0);
  let r = n => Math.round(n * 100) / 100;
  return { p50: r(p(0.5)), p90: r(p(0.9)), p99: r(p(0.99)), n: s.length };
}

function fromLog(logPath) {
  let text = fs.readFileSync(logPath, "utf8");
  let lines = text.split("\n");
  // Our dmabuf slots' uids start at 0x70000000 (1879048192).
  let attaches = lines.filter(
    l => /AttachExternalImage\(\) host \[DMABuf\]/.test(l) && /UID 18[0-9]{8}\b/.test(l)
  ).length;
  let nativeLayers = /NativeLayerRootWayland|AttachExternalImage/.test(text);
  let promotion = {};
  for (let l of lines) {
    let m = l.match(/Surface promotion of prim .* (failed|failure ignored) with: (.*)\.?$/);
    if (m) {
      promotion[m[2]] = (promotion[m[2]] || 0) + 1;
    }
  }
  let framePath = lines.filter(l => /rendering at .* frames/.test(l)).map(l => l.replace(/^.*?view /, "view "));
  // (AsyncTabSwitcher's "Assertion failure" on selecting an engine tab is
  // known and harmless.)
  let stallLogs = lines.filter(l => /dmabuf slots held for .* ms; dropping/.test(l)).length;
  let problems = lines.filter(l =>
    /dmabuf frames don't work|can't import dmabuf|FATAL|crash|IPDL protocol error|illegal value/i.test(l));
  return { stallLogs, nativeLayers, pageDmabufsOnOwnLayer: attaches, promotionFailures: promotion, framePath, problems };
}

async function doRun(run, base) {
  console.log(`== ${run.name}`);
  let b = await launch(run);
  let bidi;
  let result = { name: run.name, prefs: run.prefs, env: run.env || {} };
  try {
    bidi = await Bidi.connect(`${b.url}/session`.replace(/\/session\/session$/, "/session"));
    await bidi.send("session.new", { capabilities: {} });
    let chrome = await chromeContext(bidi);
    await bidi.evaluate(chrome, fs.readFileSync(path.join(HERE, "chrome.js"), "utf8"));
    result.gfx = JSON.parse(await bidi.evaluate(chrome, "JSON.stringify(__dhyanaCheck.info())"));
    result.window = JSON.parse(await bidi.evaluate(chrome, "__dhyanaCheck.windowState().then(JSON.stringify)"));
    let page = `${base}/${run.page || "blink_long.html"}`;
    if (run.kind === "blink") {
      result.blink = JSON.parse(
        await bidi.evaluate(
          chrome,
          `__dhyanaCheck.blink(${JSON.stringify(page)}, ${SECONDS}, ${
            PROFILE ? JSON.stringify(path.join(OUT, `${run.name}.profile.json`)) : "null"
          }, ${JSON.stringify({ title: run.title || "Blink long", input: run.input ?? true, hide: run.hide || 0 })}).then(JSON.stringify)`
        )
      );
    } else {
      result.tab = await bidi.evaluate(chrome, `__dhyanaCheck.geckoOpen(${JSON.stringify(page)})`);
      let content = await contentContext(bidi, page);
      await bidi.evaluate(content, RECORDER);
      let scroll = JSON.parse(await bidi.evaluate(chrome, `__dhyanaCheck.geckoScroll(${SECONDS}).then(JSON.stringify)`));
      let data = JSON.parse(await bidi.evaluate(content, "JSON.stringify(__perf)"));
      let t = geckoTimes(data);
      result.gecko = {
        frames: t.frames,
        fps: Math.round((t.frames / SECONDS) * 10) / 10,
        frameTimeMs: percentiles(t.intervals),
        inputToFrameMs: percentiles(t.latency),
        ...scroll,
      };
      await bidi.evaluate(chrome, "__dhyanaCheck.geckoClose()");
    }
    await bidi.send("browser.close").catch(() => {});
  } catch (e) {
    result.error = String(e.message || e);
  } finally {
    bidi?.close();
    await Promise.race([new Promise(r => b.child.on("exit", r)), sleep(10000)]);
    if (b.child.exitCode === null) {
      b.child.kill("SIGKILL");
      await sleep(500);
    }
    b.log.end();
    try {
      fs.rmSync(b.profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    } catch {}
  }
  result.log = fromLog(b.logPath);
  print(result);
  return result;
}

function print(r) {
  if (r.error) {
    console.log(`  ERROR: ${r.error}`);
  }
  let g = r.gfx;
  if (g) {
    console.log(`  compositor ${g.compositor}, wayland ${g.wayland}, gpu process ${g.gpuProcess}, ` +
      `WEBRENDER_COMPOSITOR ${g.features?.WEBRENDER_COMPOSITOR ?? JSON.stringify(g.features).slice(0, 200)}`);
  }
  if (r.window) {
    console.log(`  window: ${JSON.stringify(r.window)}`);
  }
  if (r.blink) {
    let s = r.blink;
    console.log(`  blink: ${s.fps} fps, ${s.dmabufFrames}/${s.frames} dmabuf frames, vsync-driven ${s.vsyncFrames}, video shown ${s.gpuFramesShown}, ` +
      `copy ${s.copyMs?.avg?.toFixed?.(2)} ms, present ${s.presentMs?.avg?.toFixed?.(2)} ms`);
    console.log(`  input->frame p50 ${s.inputToFrameMs.p50} p90 ${s.inputToFrameMs.p90} p99 ${s.inputToFrameMs.p99} ms`);
    let ff = s.firstFramePixel;
    if (ff && (ff.r < 200 || ff.g < 100)) {
      console.log(`  ! DARK FIRST FRAME: ${JSON.stringify(ff)} (the page's corner is light)`);
    }
    if (s.hidden) {
      console.log(`  hidden: ${JSON.stringify(s.hidden)}`);
    }
    if (s.stallRecoveries) {
      console.log(`  ! stall recoveries: ${s.stallRecoveries}`);
    }
    if (s.dmabufFrames) {
      console.log(`  dmabuf slots: held at most ${s.maxSlotsHeld}, released after avg ${s.releaseMs?.avg?.toFixed?.(1)} max ${s.releaseMs?.max?.toFixed?.(1)} ms`);
    }
    if (s.animations?.length) {
      console.log(`  running UI animations: ${s.animations.join("; ")}`);
    }
    console.log(`  CPU ms/s: ${JSON.stringify(s.cpuMsPerSecond)}; margin pixel ${JSON.stringify(s.marginPixel)}; scrolled ${s.scrolled}`);
  }
  if (r.gecko) {
    let s = r.gecko;
    console.log(`  gecko: ${s.fps} fps, frame time p50 ${s.frameTimeMs.p50} p99 ${s.frameTimeMs.p99} ms`);
    console.log(`  input->frame p50 ${s.inputToFrameMs.p50} p90 ${s.inputToFrameMs.p90} p99 ${s.inputToFrameMs.p99} ms`);
    console.log(`  CPU ms/s: ${JSON.stringify(s.cpuMsPerSecond)}`);
  }
  let l = r.log;
  for (let f of l.framePath) {
    console.log(`  ${f}`);
  }
  if (l.stallLogs) {
    console.log(`  stall watchdog log lines: ${l.stallLogs}`);
  }
  console.log(`  native layers in use: ${l.nativeLayers}; page dmabufs attached to their own layer: ${l.pageDmabufsOnOwnLayer}`);
  if (Object.keys(l.promotionFailures).length) {
    console.log(`  promotion failures: ${JSON.stringify(l.promotionFailures)}`);
  }
  for (let p of l.problems.slice(0, 5)) {
    console.log(`  ! ${p}`);
  }
}

let server = await serve();
let base = `http://127.0.0.1:${server.address().port}`;
console.log(`browser: ${BINARY}\npages: ${base}\nout: ${OUT}\n`);
if (!process.env.WAYLAND_DISPLAY) {
  console.log("Not a Wayland session: native layers need one.\n");
}
let results = [];
for (let run of RUNS) {
  if (ONLY?.length && !ONLY.includes(run.name)) {
    continue;
  }
  if (run.onlyIfDmabufFailed) {
    let d = results.find(r => r.name === "blink-dmabuf");
    if (!d || d.blink?.dmabufFrames > 0) {
      continue;
    }
  }
  results.push(await doRun(run, base));
}
fs.writeFileSync(path.join(OUT, "results.json"), JSON.stringify(results, null, 2));
console.log(`\nresults: ${path.join(OUT, "results.json")}`);
server.close();
