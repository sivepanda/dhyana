/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Engine registry for engine tabs. It is the only place that talks to the
 * XPCOM engine service (`@mozilla.org/zen/engine-service;1`), so a change in
 * that interface only needs changing here.
 *
 * Engines start lazily: a backend is initialized when its first view is
 * created, and shut down `zen.engines.idle-shutdown-seconds` after its last
 * view is released.
 *
 * Data folders (see "Profiles, containers and storage" in the spec, and
 * nsIZenEngineBackend.init in src/zen/engines/):
 *   <profile>/engines/<id>/ctx-<n>/   container n (0 is the default one)
 *   none (in memory)                  private browsing
 */

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  FileUtils: "resource://gre/modules/FileUtils.sys.mjs",
  gZenEngineData: "resource:///modules/zen/enginetabs/ZenEngineData.sys.mjs",
  gZenEnginePrivacy: "resource:///modules/zen/enginetabs/ZenEnginePrivacy.sys.mjs",
  gZenEngineSleep: "resource:///modules/zen/enginetabs/ZenEngineSleep.sys.mjs",
});

const ENGINE_SERVICE_CONTRACT = "@mozilla.org/zen/engine-service;1";

export const GECKO = "gecko";

/** Every engine the UI knows about, in menu order. */
export const KNOWN_ENGINES = Object.freeze(["gecko", "blink", "webkit", "mock"]);

/** What the user sees; everything else says gecko and blink. */
const ENGINE_NAMES = Object.freeze({
  gecko: "Firefox",
  blink: "Chromium",
  webkit: "WebKit",
  mock: "Mock",
});

/** Prefs that must be on for an engine to be offered, with their defaults. */
const ENGINE_PREFS = Object.freeze({
  blink: ["zen.engines.blink.enabled", true],
  webkit: ["zen.engines.webkit.enabled", false],
  mock: ["zen.engines.mock.enabled", false],
});

const IDLE_SHUTDOWN_PREF = "zen.engines.idle-shutdown-seconds";

/**
 * Sizes a view so that each pixel of its frames is one of the screen's. The
 * element may end within a pixel, and Chromium takes whole CSS pixels and
 * makes frames of whole device pixels. A frame stretched to the element would
 * be blurred, so it is a bit larger, and the element cuts that off.
 *
 * @param {DOMRect} rect the element's, CSS px
 * @param {number} dpr
 * @returns {{width: number, height: number, style: string}} The view's size in
 *   CSS px, and the CSS size for what shows its frames.
 */
export function wholePixelSize(rect, dpr) {
  // Not a pixel more for a rounding error.
  let css = length => Math.max(1, Math.ceil(length - 0.02));
  // As Chromium: gfx::ScaleToCeiledSize, with floats.
  let scale = Math.fround(dpr);
  let device = length => Math.ceil(Math.fround(length * scale)) / dpr;
  let width = css(rect.width);
  let height = css(rect.height);
  return {
    width,
    height,
    style: `width: ${device(width)}px; height: ${device(height)}px;`,
  };
}

let lastBrowserId = 0;

/**
 * A browserId for an engine tab. Real ids name a top-level browsing context
 * and count up from process ids; these name none and count down from the top.
 * Counted here because ZenEngineBrowser.mjs is loaded once per window, and a
 * tab's temporary permissions are stored under its id for all windows.
 */
export function newBrowserId() {
  return Number.MAX_SAFE_INTEGER - lastBrowserId++;
}

class nsZenEngineManager {
  #service = undefined;
  /** @type {Map<string, nsIZenEngineBackend|null>} */
  #backends = new Map();
  /** @type {Set<string>} engines whose backend has been initialized */
  #initialized = new Set();
  /** @type {Map<string, nsIZenEngineContext>} */
  #contexts = new Map();
  /** @type {Map<string, number>} live views per engine */
  #liveViews = new Map();
  /** @type {Map<string, nsITimer>} */
  #shutdownTimers = new Map();

  /** The XPCOM engine service, or null when it isn't built. */
  get service() {
    if (this.#service === undefined) {
      this.#service = null;
      try {
        if (
          ENGINE_SERVICE_CONTRACT in Cc &&
          typeof Ci.nsIZenEngineService !== "undefined"
        ) {
          this.#service = Cc[ENGINE_SERVICE_CONTRACT].getService(
            Ci.nsIZenEngineService
          );
        }
      } catch (e) {
        console.error("ZenEngineManager: engine service failed to start", e);
      }
    }
    return this.#service;
  }

  displayName(engineId) {
    return ENGINE_NAMES[engineId] || engineId;
  }

  isKnown(engineId) {
    return KNOWN_ENGINES.includes(engineId);
  }

  /**
   * Returns the backend for an engine without initializing it, or null.
   *
   * @param {string} engineId
   */
  getBackend(engineId) {
    if (engineId === GECKO || !this.service) {
      return null;
    }
    if (!this.#backends.has(engineId)) {
      let backend = null;
      try {
        backend = this.service.getBackend(engineId) || null;
      } catch (e) {
        // Unknown engine, or not built.
      }
      this.#backends.set(engineId, backend);
    }
    return this.#backends.get(engineId);
  }

  /** Engines the service says it has, before prefs and availability. */
  #serviceEngines() {
    try {
      let list = this.service?.availableEngines;
      if (!list) {
        return [];
      }
      if (typeof list === "string") {
        return list.split(",").filter(Boolean);
      }
      return Array.from(list, id => String(id));
    } catch (e) {
      console.error(e);
      return [];
    }
  }

  /**
   * Whether tabs may use this engine right now. Gecko always can.
   *
   * @param {string} engineId
   * @param {boolean} isPrivate for a private window
   */
  isAvailable(engineId, isPrivate = false) {
    return (
      engineId === GECKO ||
      (this.#isReady(engineId) && !this.blockReason(engineId, isPrivate))
    );
  }

  /**
   * Why a working engine may not be used, or null. See ZenEnginePrivacy.
   *
   * @returns {string|null} the end of a Fluent id
   */
  blockReason(engineId, isPrivate = false) {
    return engineId === "blink" && this.#isReady(engineId)
      ? lazy.gZenEnginePrivacy.blockReason(isPrivate)
      : null;
  }

  /** Whether the engine is available, or would be if the user allowed it. */
  canOffer(engineId, isPrivate = false) {
    return (
      this.isAvailable(engineId, isPrivate) ||
      lazy.gZenEnginePrivacy.canAllow(this.blockReason(engineId, isPrivate))
    );
  }

  /** Whether the engine is built, turned on and working. */
  #isReady(engineId) {
    if (!this.isKnown(engineId)) {
      return false;
    }
    let pref = ENGINE_PREFS[engineId];
    if (pref && !Services.prefs.getBoolPref(pref[0], pref[1])) {
      return false;
    }
    if (!this.#serviceEngines().includes(engineId)) {
      return false;
    }
    let backend = this.getBackend(engineId);
    try {
      return !!backend?.available;
    } catch (e) {
      return false;
    }
  }

  /** Engines tabs may use right now, Gecko first. */
  get availableEngines() {
    return this.availableEnginesFor(false);
  }

  availableEnginesFor(isPrivate) {
    return KNOWN_ENGINES.filter(id => this.isAvailable(id, isPrivate));
  }

  /** `<profile>/engines/<id>` */
  engineRootDir(engineId) {
    return PathUtils.join(PathUtils.profileDir, "engines", engineId);
  }

  /**
   * Where an engine keeps its data for a container, or null for private
   * browsing, whose data stays in memory.
   *
   * @param {string} engineId
   * @param {number} userContextId
   * @param {boolean} isPrivate
   */
  dataDirFor(engineId, userContextId, isPrivate) {
    if (isPrivate) {
      return null;
    }
    let id = Number(userContextId) || 0;
    return PathUtils.join(this.engineRootDir(engineId), `ctx-${id}`);
  }

  #ensureDir(path) {
    try {
      let dir = new lazy.FileUtils.File(path);
      if (!dir.exists()) {
        dir.create(Ci.nsIFile.DIRECTORY_TYPE, lazy.FileUtils.PERMS_DIRECTORY);
      }
    } catch (e) {
      console.error(`ZenEngineManager: could not create ${path}`, e);
    }
  }

  #ensureInitialized(engineId) {
    let backend = this.getBackend(engineId);
    if (!backend) {
      throw new Error(`Engine "${engineId}" is not available`);
    }
    if (!this.#initialized.has(engineId)) {
      this.#ensureDir(this.engineRootDir(engineId));
      if (engineId === "blink") {
        lazy.gZenEngineData.applyPending();
        lazy.gZenEnginePrivacy.start(backend);
      }
      // The backend keeps its data in <profileDir>/engines/<id>/.
      backend.init(PathUtils.profileDir);
      this.#initialized.add(engineId);
    }
    return backend;
  }

  /**
   * The data context for a container, created on first use. One per
   * (engine, container, private) triple.
   */
  getContext(engineId, userContextId = 0, isPrivate = false) {
    let backend = this.#ensureInitialized(engineId);
    userContextId = Number(userContextId) || 0;
    let key = `${engineId}:${userContextId}:${isPrivate ? 1 : 0}`;
    let ctx = this.#contexts.get(key);
    if (!ctx) {
      let dataDir = this.dataDirFor(engineId, userContextId, isPrivate);
      if (dataDir) {
        this.#ensureDir(dataDir);
      }
      ctx = backend.getContext(userContextId, isPrivate);
      if (ctx && (ctx.dataDir ?? null) !== dataDir) {
        console.warn(
          `ZenEngineManager: ${engineId} keeps container ${userContextId} in ${ctx.dataDir}, expected ${dataDir}`
        );
      }
      this.#contexts.set(key, ctx);
    }
    return ctx;
  }

  /**
   * Creates a view for one engine tab. Release it with releaseView().
   *
   * @param {string} engineId
   * @param {object} options
   * @param {number} [options.userContextId]
   * @param {boolean} [options.isPrivate]
   * @param {object} [options.viewOptions] passed to the backend as is
   * @returns {nsIZenEngineView}
   */
  createView(engineId, { userContextId = 0, isPrivate = false, viewOptions = {} } = {}) {
    if (!this.isAvailable(engineId, isPrivate)) {
      throw new Error(`Engine "${engineId}" is not available`);
    }
    let ctx = this.getContext(engineId, userContextId, isPrivate);
    let view = this.getBackend(engineId).createView(ctx, viewOptions);
    this.#cancelShutdown(engineId);
    this.#liveViews.set(engineId, (this.#liveViews.get(engineId) || 0) + 1);
    if (engineId === "blink") {
      lazy.gZenEngineSleep.start();
    }
    return view;
  }

  /** Starts Blink's host without a view, to clear its data. */
  startHost(engineId) {
    let backend = this.#ensureInitialized(engineId);
    backend.QueryInterface(Ci.nsIZenCefPrivacy).startHost();
    this.#cancelShutdown(engineId);
  }

  /**
   * Keeps an engine running without a view (downloads of closed tabs).
   * Undo it with releaseView().
   */
  holdEngine(engineId) {
    this.#cancelShutdown(engineId);
    this.#liveViews.set(engineId, this.liveViewCount(engineId) + 1);
  }

  /** Called when a view is closed; starts the idle shutdown timer. */
  releaseView(engineId) {
    let count = Math.max(0, (this.#liveViews.get(engineId) || 0) - 1);
    this.#liveViews.set(engineId, count);
    if (count === 0) {
      this.#scheduleShutdown(engineId);
    }
  }

  liveViewCount(engineId) {
    return this.#liveViews.get(engineId) || 0;
  }

  isInitialized(engineId) {
    return this.#initialized.has(engineId);
  }

  #cancelShutdown(engineId) {
    this.#shutdownTimers.get(engineId)?.cancel();
    this.#shutdownTimers.delete(engineId);
  }

  #scheduleShutdown(engineId) {
    this.#cancelShutdown(engineId);
    let seconds = Services.prefs.getIntPref(IDLE_SHUTDOWN_PREF, 300);
    if (seconds < 0) {
      return;
    }
    let timer = Cc["@mozilla.org/timer;1"].createInstance(Ci.nsITimer);
    timer.initWithCallback(
      () => {
        this.#shutdownTimers.delete(engineId);
        if (!this.liveViewCount(engineId)) {
          this.shutdown(engineId);
        }
      },
      seconds * 1000,
      Ci.nsITimer.TYPE_ONE_SHOT
    );
    this.#shutdownTimers.set(engineId, timer);
  }

  /**
   * Shuts an engine down and forgets its contexts.
   *
   * @returns {number} the pid of its process, which may take 2 s to go; or 0
   */
  shutdown(engineId) {
    this.#cancelShutdown(engineId);
    if (!this.#initialized.has(engineId)) {
      return 0;
    }
    let pid = 0;
    for (let key of [...this.#contexts.keys()]) {
      if (key.startsWith(`${engineId}:`)) {
        this.#contexts.delete(key);
      }
    }
    this.#initialized.delete(engineId);
    try {
      let backend = this.getBackend(engineId);
      if (engineId === "blink" && Ci.nsIZenCefBackendTesting) {
        pid = backend.QueryInterface(Ci.nsIZenCefBackendTesting).hostPid;
        lazy.gZenEnginePrivacy.stop();
      }
      backend?.shutdown();
    } catch (e) {
      console.error(e);
    }
    if (pid) {
      lazy.gZenEngineData.finishPending(pid).catch(console.error);
    }
    return pid;
  }

  /** For tests: drop cached service lookups, e.g. after flipping prefs. */
  resetForTesting() {
    for (let id of [...this.#initialized]) {
      this.shutdown(id);
    }
    this.#backends.clear();
    this.#liveViews.clear();
    this.#service = undefined;
  }
}

export const gZenEngineManager = new nsZenEngineManager();
