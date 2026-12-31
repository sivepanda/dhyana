/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Chrome DevTools docked inside a Blink tab's <zen-engine-browser>.
 *
 * The engine opens DevTools as one more view (nsIZenEngineSurface
 * .showDevTools). This module gives it a second surface next to the page,
 * a splitter, and a small bar to dock it at the bottom or right or close
 * it, and forwards input to it the way <zen-engine-browser> does for the
 * page. Loaded on first use (F12, Ctrl+Shift+I/C, the context menu's
 * Inspect).
 *
 * Prefs (CSS px): zen.engines.devtools.dock ("bottom" | "right"),
 * zen.engines.devtools.size-bottom, zen.engines.devtools.size-right.
 */

const PREF_DOCK = "zen.engines.devtools.dock";
const PREF_SIZE = {
  bottom: "zen.engines.devtools.size-bottom",
  right: "zen.engines.devtools.size-right",
};
const DEFAULT_SIZE = { bottom: 320, right: 480 };
// Neither the page nor DevTools gets smaller than this.
const MIN_SIZE = 120;

const FTL = "browser/zen-engine-tabs.ftl";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  gZenEngineKeys: "resource:///modules/zen/enginetabs/ZenEngineKeys.sys.mjs",
  wholePixelSize: "resource:///modules/zen/enginetabs/ZenEngineManager.sys.mjs",
});
ChromeUtils.defineLazyGetter(lazy, "l10n", () => new Localization([FTL], true));

function label(id) {
  let [msg] = lazy.l10n.formatMessagesSync([{ id }]);
  let out = {};
  for (let { name, value } of msg?.attributes || []) {
    out[name] = value;
  }
  return out;
}

function interfaceList(...names) {
  return names.filter(name => typeof Ci[name] !== "undefined");
}

// Layout-critical styles are inline, as for the page's placeholder; looks
// are in zen-engine-tabs.css.
const MARKUP = `
  <html:div class="zen-engine-devtools-splitter" role="separator"
            style="flex: none; min-width: 4px; min-height: 4px;"/>
  <html:div class="zen-engine-devtools"
            style="display: flex; flex-direction: column; flex: none; min-width: 0; min-height: 0; background: Canvas;">
    <html:div class="zen-engine-devtools-bar"
              style="display: flex; flex: none; justify-content: flex-end;">
      <html:button class="zen-engine-devtools-dock-bottom" data-dock="bottom">⬓</html:button>
      <html:button class="zen-engine-devtools-dock-right" data-dock="right">◨</html:button>
      <html:button class="zen-engine-devtools-close">✕</html:button>
    </html:div>
    <html:div class="zen-engine-devtools-content" tabindex="-1"
              style="flex: 1; position: relative; overflow: hidden; outline: none; min-width: 0; min-height: 0;">
      <html:canvas class="zen-engine-surface" hidden="true"
                   style="position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none;"/>
      <html:canvas class="zen-engine-popup" hidden="true"
                   style="position: absolute; pointer-events: none;"/>
    </html:div>
  </html:div>`;

/** Receives the DevTools view's callbacks for its dock. */
class DevToolsDelegate {
  #dock;

  QueryInterface = ChromeUtils.generateQI(
    interfaceList(
      "nsIZenEngineViewDelegate",
      "nsIZenEngineLifecycleDelegate",
      "nsIZenEngineContextMenuDelegate"
    )
  );

  constructor(dock) {
    this.#dock = dock;
  }

  detach() {
    this.#dock = null;
  }

  onFirstPaint() {
    this.#dock?.onFirstPaint();
  }
  onURLChanged() {}
  onTitleChanged() {}
  onFaviconChanged() {}
  onLoadingStateChanged() {}
  onLoadProgress() {}
  onLoadError() {}
  onCursorChanged(cursor) {
    this.#dock?.setCursor(cursor);
  }
  onStatusMessage() {}
  onAudioStateChanged() {}
  // Links in DevTools (sources, docs) open as tabs of the inspected tab.
  onNewWindowRequest(req) {
    let browser = this.#dock?.browser;
    return browser ? browser.onNewWindowRequest(req) : Promise.resolve("deny");
  }
  onCrashed() {
    this.#dock?.close({ fromEngine: true });
  }
  onCloseRequested() {
    this.#dock?.close({ fromEngine: true });
  }
  onContextMenu(menu) {
    this.#dock?.showContextMenu(menu);
  }
  onContextMenuClosed(requestId) {
    this.#dock?.closeContextMenu(requestId);
  }
}

/**
 * Stands in for <zen-engine-browser> when ZenEngineContextMenu shows a menu
 * for the DevTools surface: only the engine's edit commands apply.
 */
class DevToolsMenuTarget {
  isDevToolsSurface = true;
  canGoBack = false;
  canGoForward = false;
  #dock;

  constructor(dock) {
    this.#dock = dock;
  }
  get documentGlobal() {
    return this.#dock.browser.documentGlobal;
  }
  get userContextId() {
    return this.#dock.browser.userContextId;
  }
  getBoundingClientRect() {
    return this.#dock.content.getBoundingClientRect();
  }
  contextMenuCommand(requestId, command, arg = "") {
    try {
      this.#dock.view
        ?.QueryInterface(Ci.nsIZenEngineSurface)
        .contextMenuCommand(requestId, command, arg);
    } catch (e) {
      console.error("DevTools contextMenuCommand", e);
    }
  }
}

class DevToolsDock {
  browser;
  view = null;
  content = null;
  #delegate = null;
  #nodes = [];
  #side = "bottom";
  #resizeObserver = null;
  #lastSize = "";
  #inputHandler = null;
  #menuTarget = null;
  #pendingInspectMode = false;
  #pendingPanel = "";
  /** The panel last asked for. */
  panel = "";

  constructor(browser) {
    this.browser = browser;
  }

  get isOpen() {
    return !!this.view;
  }

  get side() {
    return this.#side;
  }

  /**
   * @param {object} [opts]
   * @param {number} [opts.x] element to inspect, CSS px in the page
   * @param {number} [opts.y]
   * @param {boolean} [opts.inspectMode] start DevTools' element picker
   * @param {string} [opts.panel] panel to show: "elements", "console",
   *   "network" and so on, by Chromium's names
   */
  open({ x = -1, y = -1, inspectMode = false, panel = "" } = {}) {
    let page = this.browser.engineView;
    if (!Ci.nsIZenEngineSurface || !(page instanceof Ci.nsIZenEngineSurface)) {
      return false;
    }
    let wasOpen = this.isOpen;
    if (!wasOpen) {
      this.#build();
    }
    let rect = this.content.getBoundingClientRect();
    let dpr = this.browser.documentGlobal.devicePixelRatio || 1;
    let view;
    try {
      view = page.showDevTools(
        x,
        y,
        Math.max(rect.width, 1),
        Math.max(rect.height, 1),
        dpr
      );
    } catch (e) {
      console.error("showDevTools", e);
      if (!wasOpen) {
        this.#teardown();
      }
      return false;
    }
    if (!wasOpen || view !== this.view) {
      this.#attach(view);
    }
    if (inspectMode) {
      this.#pendingInspectMode = true;
      if (this.#painted) {
        this.#startInspectMode();
      }
    }
    this.panel = panel;
    if (panel) {
      this.#pendingPanel = panel;
      if (this.#painted) {
        this.#showPanel();
      }
    }
    this.content.focus();
    return true;
  }

  #showPanel() {
    this.browser.sendUIMessage("devToolsPanel", { panel: this.#pendingPanel });
    this.#pendingPanel = "";
  }

  /**
   * @param {object} [opts]
   * @param {boolean} [opts.fromEngine] the engine closed DevTools already
   */
  close({ fromEngine = false } = {}) {
    let view = this.view;
    if (!view && !this.#nodes.length) {
      return;
    }
    this.view = null;
    this.#delegate?.detach();
    this.#delegate = null;
    if (!fromEngine) {
      try {
        this.browser.engineView
          ?.QueryInterface(Ci.nsIZenEngineSurface)
          .closeDevTools();
      } catch (e) {}
    }
    try {
      view?.close();
    } catch (e) {}
    this.#teardown();
    let focusPage = this.browser.documentGlobal.gBrowser?.selectedBrowser ===
      this.browser;
    if (focusPage) {
      this.browser.focus();
    }
    this.browser.dispatchEvent(
      new this.browser.documentGlobal.CustomEvent("ZenEngineDevToolsClosed", {
        bubbles: true,
      })
    );
  }

  setSide(side) {
    if (side !== "bottom" && side !== "right") {
      return;
    }
    this.#side = side;
    Services.prefs.setStringPref(PREF_DOCK, side);
    this.#layout();
  }

  setCursor(cursor) {
    if (this.content) {
      this.content.style.cursor = cursor || "";
    }
  }

  // Frames
  // ------

  #painted = false;

  onFirstPaint() {
    this.#painted = true;
    for (let canvas of this.content?.querySelectorAll("canvas") || []) {
      canvas.hidden = canvas.classList.contains("zen-engine-popup");
    }
    if (this.#pendingPanel) {
      this.#showPanel();
    }
    if (this.#pendingInspectMode) {
      this.#startInspectMode();
    }
    this.browser.dispatchEvent(
      new this.browser.documentGlobal.CustomEvent("ZenEngineDevToolsPainted", {
        bubbles: true,
      })
    );
  }

  /** DevTools' own shortcut for its element picker. */
  #startInspectMode() {
    this.#pendingInspectMode = false;
    let mac = Services.appinfo.OS === "Darwin";
    let View = Ci.nsIZenEngineView;
    let mods =
      (mac ? View.MODIFIER_META | View.MODIFIER_ALT : View.MODIFIER_CONTROL) |
      View.MODIFIER_SHIFT;
    try {
      this.view.setFocus(true);
      this.view.sendKey("keydown", "C", "KeyC", 67, "", mods, false);
      this.view.sendKey("keyup", "C", "KeyC", 67, "", mods, false);
    } catch (e) {
      console.error("DevTools inspect mode", e);
    }
  }

  // Building and layout
  // -------------------

  #build() {
    let win = this.browser.documentGlobal;
    let side = Services.prefs.getStringPref(PREF_DOCK, "bottom");
    this.#side = side === "right" ? "right" : "bottom";
    let fragment = win.MozXULElement.parseXULToFragment(MARKUP);
    this.#nodes = [...fragment.children];
    this.browser.appendChild(fragment);
    let pane = this.browser.querySelector(":scope > .zen-engine-devtools");
    this.content = pane.querySelector(".zen-engine-devtools-content");

    for (let button of pane.querySelectorAll("button")) {
      let id = button.dataset.dock
        ? `zen-engine-devtools-dock-${button.dataset.dock}`
        : "zen-engine-devtools-close";
      let { tooltiptext } = label(id);
      if (tooltiptext) {
        button.title = tooltiptext;
        button.setAttribute("aria-label", tooltiptext);
      }
      button.addEventListener("click", () => {
        if (button.dataset.dock) {
          this.setSide(button.dataset.dock);
        } else {
          this.close();
        }
      });
    }
    this.#initSplitter(
      this.browser.querySelector(":scope > .zen-engine-devtools-splitter")
    );
    this.#attachInput();
    this.#layout();
    this.#resizeObserver = new win.ResizeObserver(() => this.#updateSize());
    this.#resizeObserver.observe(this.content);
  }

  #teardown() {
    this.#resizeObserver?.disconnect();
    this.#resizeObserver = null;
    for (let node of this.#nodes) {
      node.remove();
    }
    this.#nodes = [];
    this.content = null;
    this.#painted = false;
    this.#lastSize = "";
    this.browser.removeAttribute("zen-devtools-dock");
    this.browser.style.flexDirection = "";
  }

  #size() {
    let pref = PREF_SIZE[this.#side];
    let size = Services.prefs.getIntPref(pref, DEFAULT_SIZE[this.#side]);
    let rect = this.browser.getBoundingClientRect();
    let total = this.#side === "bottom" ? rect.height : rect.width;
    if (total > 2 * MIN_SIZE) {
      size = Math.min(Math.max(size, MIN_SIZE), total - MIN_SIZE);
    }
    return size;
  }

  #layout() {
    let pane = this.browser.querySelector(":scope > .zen-engine-devtools");
    if (!pane) {
      return;
    }
    let bottom = this.#side === "bottom";
    this.browser.setAttribute("zen-devtools-dock", this.#side);
    this.browser.style.flexDirection = bottom ? "column" : "row";
    let size = `${this.#size()}px`;
    pane.style.height = bottom ? size : "";
    pane.style.width = bottom ? "" : size;
    for (let button of pane.querySelectorAll("button[data-dock]")) {
      button.toggleAttribute("selected", button.dataset.dock === this.#side);
    }
  }

  #initSplitter(splitter) {
    let drag = null;
    splitter.addEventListener("pointerdown", event => {
      if (event.button !== 0) {
        return;
      }
      let pane = this.browser.querySelector(":scope > .zen-engine-devtools");
      let rect = pane.getBoundingClientRect();
      drag = {
        start: this.#side === "bottom" ? event.screenY : event.screenX,
        size: this.#side === "bottom" ? rect.height : rect.width,
      };
      splitter.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    splitter.addEventListener("pointermove", event => {
      if (!drag) {
        return;
      }
      let pos = this.#side === "bottom" ? event.screenY : event.screenX;
      let rect = this.browser.getBoundingClientRect();
      let total = this.#side === "bottom" ? rect.height : rect.width;
      let size = Math.round(drag.size - (pos - drag.start));
      size = Math.min(Math.max(size, MIN_SIZE), Math.max(total - MIN_SIZE, MIN_SIZE));
      Services.prefs.setIntPref(PREF_SIZE[this.#side], size);
      this.#layout();
    });
    let end = event => {
      if (drag) {
        drag = null;
        splitter.releasePointerCapture?.(event.pointerId);
      }
    };
    splitter.addEventListener("pointerup", end);
    splitter.addEventListener("pointercancel", end);
  }

  #attach(view) {
    this.view = view;
    this.#delegate = new DevToolsDelegate(this);
    view.setDelegate(this.#delegate);
    let canvases = [".zen-engine-surface", ".zen-engine-popup"].map(sel => {
      let canvas = this.content.querySelector(sel);
      canvas.getContext("bitmaprenderer");
      return canvas;
    });
    view.QueryInterface(Ci.nsIZenEngineSurface).attachSurface(...canvases);
    this.#lastSize = "";
    this.#updateSize();
  }

  #updateSize() {
    if (!this.view || !this.content) {
      return;
    }
    let rect = this.content.getBoundingClientRect();
    let dpr = this.browser.documentGlobal.devicePixelRatio || 1;
    let size = `${rect.width}x${rect.height}@${dpr}`;
    if (size === this.#lastSize || !rect.width || !rect.height) {
      return;
    }
    this.#lastSize = size;
    try {
      let { width, height, style } = lazy.wholePixelSize(rect, dpr);
      this.content.querySelector(".zen-engine-surface").style.cssText += style;
      this.view.setSize(width, height, dpr);
    } catch (e) {}
  }

  // Context menu (edit commands only)
  // ---------------------------------

  showContextMenu(menu) {
    this.#menuTarget ??= new DevToolsMenuTarget(this);
    ChromeUtils.importESModule(
      "resource:///modules/zen/enginetabs/ZenEngineContextMenu.sys.mjs"
    ).showEngineContextMenu(this.#menuTarget, menu);
  }

  closeContextMenu(requestId) {
    if (this.#menuTarget) {
      ChromeUtils.importESModule(
        "resource:///modules/zen/enginetabs/ZenEngineContextMenu.sys.mjs"
      ).closeEngineContextMenu(this.#menuTarget, requestId);
    }
  }

  // Input
  // -----

  #attachInput() {
    this.#inputHandler = event => this.#onInput(event);
    for (let type of [
      "mousedown",
      "mouseup",
      "mousemove",
      "contextmenu",
      "wheel",
      "keydown",
      "keyup",
      "focus",
      "blur",
    ]) {
      this.content.addEventListener(type, this.#inputHandler);
    }
  }

  #modifiers(event) {
    let View = Ci.nsIZenEngineView;
    let bits = 0;
    if (event.shiftKey) {
      bits |= View.MODIFIER_SHIFT;
    }
    if (event.ctrlKey) {
      bits |= View.MODIFIER_CONTROL;
    }
    if (event.altKey) {
      bits |= View.MODIFIER_ALT;
    }
    if (event.metaKey) {
      bits |= View.MODIFIER_META;
    }
    if (event.getModifierState?.("CapsLock")) {
      bits |= View.MODIFIER_CAPSLOCK;
    }
    return bits;
  }

  #point(event) {
    let rect = this.content.getBoundingClientRect();
    return [event.clientX - rect.left, event.clientY - rect.top];
  }

  // Keys the browser keeps while DevTools has focus (tab and window
  // shortcuts, and Zen's). DevTools gets its own (Ctrl+F, Ctrl+P, Ctrl+[, …)
  // and the editing keys.
  #isBrowserShortcut(event) {
    if (
      (event.ctrlKey || event.altKey || event.metaKey) &&
      lazy.gZenEngineKeys.isReserved(event)
    ) {
      return true;
    }
    let accel = Services.appinfo.OS === "Darwin" ? event.metaKey : event.ctrlKey;
    if (accel && !event.shiftKey && !event.altKey) {
      return ["t", "w", "n", "l", "q", "tab", "pageup", "pagedown"].includes(
        event.key.toLowerCase()
      );
    }
    return ["F5", "F6", "F11"].includes(event.key) || event.key === "Tab" && event.ctrlKey;
  }

  #onInput(event) {
    let view = this.view;
    if (!view) {
      return;
    }
    try {
      switch (event.type) {
        case "mousedown":
        case "mouseup":
        case "mousemove": {
          if (event.type === "mousedown") {
            this.content.focus();
          }
          let button =
            event.type === "mousemove" && !event.buttons
              ? Ci.nsIZenEngineView.BUTTON_NONE
              : event.button;
          view.sendMouse(
            event.type,
            ...this.#point(event),
            button,
            this.#modifiers(event),
            event.type === "mousemove" ? 0 : event.detail || 1
          );
          break;
        }
        case "contextmenu":
          event.preventDefault();
          break;
        case "wheel":
          view.sendWheel(
            ...this.#point(event),
            event.deltaX,
            event.deltaY,
            event.deltaMode,
            this.#modifiers(event)
          );
          event.preventDefault();
          break;
        case "keydown":
        case "keyup": {
          if (event.defaultPrevented || this.#isBrowserShortcut(event)) {
            return;
          }
          let text =
            event.type === "keydown" &&
            event.key.length === 1 &&
            !event.ctrlKey &&
            !event.metaKey
              ? event.key
              : "";
          view.sendKey(
            event.type,
            event.key,
            event.code,
            event.keyCode,
            text,
            this.#modifiers(event),
            event.repeat
          );
          if (event.type === "keydown") {
            event.preventDefault();
          }
          break;
        }
        case "focus":
          view.setFocus(true);
          break;
        case "blur":
          view.setFocus(false);
          break;
      }
    } catch (e) {
      // The view died between the event and here; close() follows.
    }
  }
}

const gDocks = new WeakMap();

function dockFor(browser, create) {
  let dock = gDocks.get(browser);
  if (!dock && create) {
    dock = new DevToolsDock(browser);
    gDocks.set(browser, dock);
  }
  return dock;
}

/** Opens (or focuses) DevTools for a Blink tab's <zen-engine-browser>. */
export function showEngineDevTools(browser, opts) {
  return dockFor(browser, true).open(opts);
}

export function closeEngineDevTools(browser) {
  dockFor(browser, false)?.close();
}

/** F12 / Ctrl+Shift+I: open, or close when DevTools is open. With a panel,
 * only that panel's own button or key closes it again. */
export function toggleEngineDevTools(browser, opts) {
  let dock = dockFor(browser, true);
  if (
    dock.isOpen &&
    !opts?.inspectMode &&
    (!opts?.panel || opts.panel === dock.panel)
  ) {
    dock.close();
    return false;
  }
  return dock.open(opts);
}

/** The dock of a browser, if DevTools was opened in it (tests). */
export function engineDevToolsDock(browser) {
  return dockFor(browser, false) ?? null;
}
