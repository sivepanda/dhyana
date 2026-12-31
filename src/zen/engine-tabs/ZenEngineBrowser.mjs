/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * <zen-engine-browser engine="blink|webkit|mock">
 *
 * Stands in for <browser> in a tab whose page runs in another engine. It
 * implements the part of the MozBrowser API that tabbrowser, the URL bar and
 * Zen use, on top of an nsIZenEngineView, and turns the engine's callbacks
 * into the web progress notifications tabbrowser listens to.
 *
 * Loaded into each browser window (global: "current") by ZenEngineRouter.
 *
 * Differences from <browser> that callers must expect:
 * - browsingContext, docShell, contentWindow and messageManager are null.
 *   webProgress.browsingContext is a stub without an embedderElement.
 * - frameLoader is a stub whose remoteTab is null.
 * - Until engine frames are composited, the content area shows a
 *   placeholder (engine name and URL). Input is still forwarded.
 */

const { AppConstants } = ChromeUtils.importESModule(
  "resource://gre/modules/AppConstants.sys.mjs"
);
const { gZenEngineManager, newBrowserId, wholePixelSize } =
  ChromeUtils.importESModule(
    "resource:///modules/zen/enginetabs/ZenEngineManager.sys.mjs"
  );

// dhyana: loaded on the first context menu.
const CONTEXT_MENU_MODULE =
  "resource:///modules/zen/enginetabs/ZenEngineContextMenu.sys.mjs";
// dhyana: loaded on the first device chooser (WebUSB/HID/Serial/Bluetooth).
const DEVICE_CHOOSER_MODULE =
  "resource:///modules/zen/enginetabs/ZenEngineDeviceChooser.sys.mjs";
// dhyana: Chrome DevTools dock, loaded on first use.
const DEVTOOLS_MODULE =
  "resource:///modules/zen/enginetabs/ZenEngineDevTools.sys.mjs";
// dhyana: dialogs, downloads, permissions, find, … loaded on first use.
const UI_MODULE = "resource:///modules/zen/enginetabs/ZenEngineUI.sys.mjs";

// dhyana: passwords and autofill, loaded with the first form.
const AUTOFILL_MODULE =
  "resource:///modules/zen/enginetabs/ZenEngineAutofill.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  NetUtil: "resource://gre/modules/NetUtil.sys.mjs",
  PrivateBrowsingUtils: "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
  gZenEnginePrivacy: "resource:///modules/zen/enginetabs/ZenEnginePrivacy.sys.mjs",
  gZenEngineDrag: "resource:///modules/zen/enginetabs/ZenEngineDrag.sys.mjs", // dhyana
  gZenEngineExtensions:
    "resource:///modules/zen/enginetabs/ZenEngineExtensions.sys.mjs", // dhyana
  gZenEngineKeys: "resource:///modules/zen/enginetabs/ZenEngineKeys.sys.mjs", // dhyana
  gZenEngineDrm: "resource:///modules/zen/enginetabs/ZenEngineDrm.sys.mjs", // dhyana
  gZenEnginePip: "resource:///modules/zen/enginetabs/ZenEnginePip.sys.mjs", // dhyana
  gZenEngineRouter: "resource:///modules/zen/enginetabs/ZenEngineRouter.sys.mjs",
  ZenEngineHistory: "resource:///modules/zen/enginetabs/ZenEngineHistory.sys.mjs", // dhyana
});

const {
  STATE_START,
  STATE_STOP,
  STATE_IS_REQUEST,
  STATE_IS_DOCUMENT,
  STATE_IS_NETWORK,
  STATE_IS_WINDOW,
  STATE_IS_SECURE,
  STATE_IS_INSECURE,
  LOCATION_CHANGE_SAME_DOCUMENT,
} = Ci.nsIWebProgressListener;

const NOTIFY_FOR = {
  onStateChange: Ci.nsIWebProgress.NOTIFY_STATE_ALL,
  onProgressChange: Ci.nsIWebProgress.NOTIFY_PROGRESS,
  onProgressChange64: Ci.nsIWebProgress.NOTIFY_PROGRESS,
  onStatusChange: Ci.nsIWebProgress.NOTIFY_STATUS,
  onSecurityChange: Ci.nsIWebProgress.NOTIFY_SECURITY,
  onLocationChange: Ci.nsIWebProgress.NOTIFY_LOCATION,
  onContentBlockingEvent: Ci.nsIWebProgress.NOTIFY_CONTENT_BLOCKING,
};

const TOP_LEVEL_LOAD =
  STATE_IS_REQUEST | STATE_IS_DOCUMENT | STATE_IS_NETWORK | STATE_IS_WINDOW;

// Schemes an engine may load. Everything else (file:, chrome:, about: pages
// other than about:blank, …) stays out of engine tabs.
const ENGINE_SCHEMES = new Set(["http", "https", "data", "blob"]);

const BLANK_URI = Services.io.newURI("about:blank");

function interfaceList(...names) {
  return names.filter(name => typeof Ci[name] !== "undefined");
}

function toURI(spec) {
  if (spec instanceof Ci.nsIURI) {
    return spec;
  }
  try {
    return Services.io.newURI(spec);
  } catch (e) {
    return null;
  }
}

/**
 * The engine browser's web progress. nsIWebProgress is a builtin interface,
 * so this can't be passed where XPCOM wants one; its listeners are JS
 * (tabbrowser's TabProgressListener, browser.js, Zen modules).
 */
class ZenEngineWebProgress {
  #browser;
  #listeners = [];

  QueryInterface = ChromeUtils.generateQI(["nsIWebProgress"]);

  constructor(browser) {
    this.#browser = browser;
  }

  get isTopLevel() {
    return true;
  }

  get isLoadingDocument() {
    return this.#browser.isLoadingDocument;
  }

  get loadType() {
    return 0;
  }

  /**
   * dhyana: listeners take the <browser> from here to ask its content process
   * (reader view, picture-in-picture, translations), and stop if there is none.
   * The element's own browsingContext stays null: code tests that, or hands it
   * to Gecko.
   */
  browsingContext = Object.freeze({ embedderElement: null });

  get DOMWindow() {
    return null;
  }

  get target() {
    return this.#browser;
  }

  addProgressListener(listener, mask = Ci.nsIWebProgress.NOTIFY_ALL) {
    if (!this.#listeners.some(l => l.listener === listener)) {
      this.#listeners.push({ listener, mask });
    }
  }

  removeProgressListener(listener) {
    this.#listeners = this.#listeners.filter(l => l.listener !== listener);
  }

  removeAllProgressListeners() {
    this.#listeners = [];
  }

  notify(method, ...args) {
    let flag = NOTIFY_FOR[method] ?? Ci.nsIWebProgress.NOTIFY_ALL;
    for (let { listener, mask } of [...this.#listeners]) {
      if (!(mask & flag)) {
        continue;
      }
      try {
        if (typeof listener[method] === "function") {
          listener[method](this, ...args);
        }
      } catch (e) {
        console.error(`ZenEngineWebProgress.${method}`, e);
      }
    }
  }
}

/**
 * Receives the engine's callbacks and hands them to the element. XPCOM can't
 * wrap a DOM element as a JS-implemented interface, so the element
 * implements the callbacks and this object forwards them.
 */
class ZenEngineViewDelegate {
  #browser;

  QueryInterface = ChromeUtils.generateQI(
    // dhyana: lifecycle, context menu, device chooser and browser UI delegates
    interfaceList(
      "nsIZenEngineViewDelegate",
      "nsIZenEngineLifecycleDelegate",
      "nsIZenEngineContextMenuDelegate",
      "nsIZenEngineDeviceChooserDelegate",
      "nsIZenEngineUIDelegate",
      "nsIZenEngineMediaDelegate",
      "nsIZenEngineAutofillDelegate"
    )
  );

  constructor(browser) {
    this.#browser = browser;
  }

  detach() {
    this.#browser = null;
  }

  static {
    for (let name of [
      "onFirstPaint",
      "onURLChanged",
      "onTitleChanged",
      "onFaviconChanged",
      "onLoadingStateChanged",
      "onLoadProgress",
      "onLoadError",
      "onCursorChanged",
      "onStatusMessage",
      "onAudioStateChanged",
      "onNewWindowRequest",
      "onCrashed", // dhyana
      "onCloseRequested", // dhyana
      "onContextMenu", // dhyana
      "onContextMenuClosed", // dhyana
      "onDeviceChooser", // dhyana
      "onDeviceChooserUpdate", // dhyana
      "onDeviceChooserClosed", // dhyana
      "onUIMessage", // dhyana
      "onEmeBlocked", // dhyana
      "onMediaControllerActivated", // dhyana
      "onMediaFocusRequested", // dhyana
      "onPictureInPictureChange", // dhyana
      "onAutofillEvent", // dhyana
    ]) {
      this.prototype[name] = function (...args) {
        let browser = this.#browser;
        if (!browser) {
          return undefined;
        }
        try {
          return browser[name](...args);
        } catch (e) {
          console.error(`<zen-engine-browser>.${name}`, e);
          return undefined;
        }
      };
    }
  }
}

class nsZenEngineBrowser extends MozXULElement {
  static #placeholderMarkup = `
    <html:div class="zen-engine-placeholder" tabindex="-1"
              style="flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; min-width: 0; min-height: 0; outline: none; background: Canvas; color: GrayText; position: relative; overflow: hidden;">
      <html:canvas class="zen-engine-surface" hidden="true" style="position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none;"/>
      <html:canvas class="zen-engine-popup" hidden="true" style="position: absolute; pointer-events: none;"/>
      <html:video class="zen-engine-video" hidden="true" muted="true" style="position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; object-fit: fill;"/>
      <html:div class="zen-engine-placeholder-engine"></html:div>
      <html:div class="zen-engine-placeholder-url"></html:div>
      <html:div class="zen-engine-placeholder-status"></html:div>
    </html:div>`;

  // Set by Tabbrowser.createBrowser; SessionStore keys tabs by it.
  permanentKey = null;
  droppedLinkHandler = null;
  mIconURL = null;
  lastURI = null;
  lastLocationChange = 0;
  registeredOpenURI = null;
  originalURI = null;
  initialPageLoadedFromUserAction = null;
  initiatedFromNonWebControlled = false;
  isNavigating = false;
  hasContentOpener = false;
  authPromptAbuseCounter = undefined;
  mDestroyed = false;

  #view = null;
  #delegate = null;
  #viewEngine = null;
  #webProgress = new ZenEngineWebProgress(this);
  #currentURI = BLANK_URI;
  #documentURI = BLANK_URI;
  #pendingURL = null;
  #title = "";
  #loading = false;
  #canGoBack = false;
  #canGoForward = false;
  #active = false;
  #zoom = 1;
  #muted = false;
  #userTypedValue = null;
  #startedLoadSinceTyping = false;
  #errorText = null;
  #firstPaint = false;
  #principalCache = null;
  #resizeObserver = null;
  #tabObserver = null;
  #observedTab = null;
  #lastSize = null;
  #inputHandler = null;
  #crashed = false; // dhyana
  // dhyana: back/forward and session store data (ZenEngineHistory.sys.mjs).
  #historyState = null;
  // dhyana: restored or unloaded: no view until the tab is shown.
  #deferred = false;
  #devToolsUsed = false; // dhyana
  #uiUsed = false; // dhyana
  #userInteracted = false; // dhyana: since the page loaded
  #autofill = null; // dhyana
  #lastUserInput = -Infinity; // dhyana
  static #devToolsKeyWindows = new WeakSet(); // dhyana

  // Remote-browser code checks frameLoader.remoteTab; null reads as "no
  // content process". Session store asks it to flush tab state: engine tabs
  // write theirs on every change, so flushing writes it once more.
  frameLoader = Object.freeze({
    remoteTab: null,
    isZenEngineStub: true,
    requestTabStateFlush: () => {
      this.#history.persist();
      return Promise.resolve(true);
    },
  });

  get #history() {
    return (this.#historyState ??= new lazy.ZenEngineHistory(this));
  }

  urlbarChangeTracker = {
    _startedLoadSinceLastUserTyping: false,
    startedLoad: () => {
      this.urlbarChangeTracker._startedLoadSinceLastUserTyping = true;
    },
    finishedLoad: () => {
      this.urlbarChangeTracker._startedLoadSinceLastUserTyping = false;
    },
    userTyped: () => {
      this.urlbarChangeTracker._startedLoadSinceLastUserTyping = false;
    },
  };

  connectedCallback() {
    if (this.delayConnectedCallback()) {
      return;
    }
    if (!this.querySelector(":scope > .zen-engine-placeholder")) {
      this.appendChild(
        MozXULElement.parseXULToFragment(nsZenEngineBrowser.#placeholderMarkup)
      );
      this.#attachInput();
    }
    // Fill the browser stack the way <browser> does, with or without the
    // stylesheet.
    this.style.display = "flex";
    this.style.flex = "1";
    this.style.minWidth = "0";
    this.style.minHeight = "0";
    // The placeholder handles its own tooltips; the HTML tooltip expects a
    // content process behind it.
    this.removeAttribute("tooltip");
    // Same for the content context menu: it is filled from a content-process
    // actor. Engine context menus arrive through onContextMenu instead.
    this.removeAttribute("contextmenu");
    this.#updatePlaceholder();

    this.#resizeObserver ??= new this.documentGlobal.ResizeObserver(() =>
      this.#updateSize()
    );
    this.#resizeObserver.observe(this);
    // dhyana: the page is the placeholder; DevTools may share the element.
    this.#resizeObserver.observe(this.#content);
    nsZenEngineBrowser.#installDevToolsKeys(this.documentGlobal);
    nsZenEngineBrowser.#closeViewsWith(this.documentGlobal);
    nsZenEngineBrowser.#hideGeckoButtonsIn(this.documentGlobal);
    if (!this.#deferred) {
      this.#ensureView();
    }
    this.#observeTab();
  }

  disconnectedCallback() {
    // Moving the element (split view, glance, reopen) disconnects it for a
    // moment; the view stays alive until destroy().
    this.#resizeObserver?.disconnect();
  }

  // Engine and view
  // ---------------

  get zenEngine() {
    return this.getAttribute("engine") || null;
  }

  get isZenEngineBrowser() {
    return true;
  }

  /** Set for the popup of an extension's button, which has no tab:
   * {id, isPrivate, onClose, onNewWindow}. */
  extensionPopup = null;

  /** The nsIZenEngineView behind this tab, for tests and Zen features. */
  get engineView() {
    return this.#view;
  }

  get engineTab() {
    return this.#tab;
  }

  get userContextId() {
    return parseInt(this.getAttribute("usercontextid")) || 0;
  }

  get isPrivate() {
    if (this.extensionPopup) {
      return this.extensionPopup.isPrivate;
    }
    return lazy.PrivateBrowsingUtils.isWindowPrivate(this.documentGlobal);
  }

  #ensureView() {
    if (this.#view || this.mDestroyed || !this.isConnected) {
      return this.#view;
    }
    this.#deferred = false; // dhyana
    let engine = this.zenEngine;
    let dpr = this.documentGlobal.devicePixelRatio || 1;
    // dhyana
    let { width, height } = wholePixelSize(
      this.#content.getBoundingClientRect(),
      dpr
    );
    try {
      this.#view = gZenEngineManager.createView(engine, {
        userContextId: this.userContextId,
        isPrivate: this.isPrivate,
        viewOptions: {
          initialURL: this.#pendingURL || undefined,
          width,
          height,
          devicePixelRatio: dpr,
          active: this.#active,
          frameRate: this.#screenRefreshRate(), // dhyana
        },
      });
      this.#viewEngine = engine;
      // dhyana: downloads can come without a view.
      ChromeUtils.importESModule(UI_MODULE).gZenEngineUI.start(
        this.documentGlobal
      );
    } catch (e) {
      console.error(`<zen-engine-browser>: no view for "${engine}"`, e);
      this.#errorText = `${gZenEngineManager.displayName(engine)} isn't available.`;
      this.#updatePlaceholder();
      return null;
    }
    this.#delegate = new ZenEngineViewDelegate(this);
    this.#call("setDelegate", this.#delegate);
    this.#attachSurface(); // dhyana
    this.#call("setActive", this.#active);
    if (this.#zoom !== 1) {
      this.#call("setZoom", this.#zoom);
    }
    if (this.#muted) {
      this.#call("setMuted", true);
    }
    this.#updateSize();
    if (this.#pendingURL) {
      this.#call("loadURI", this.#pendingURL);
    }
    // dhyana: a restored or unloaded tab is loaded now.
    let tab = this.#tab;
    if (tab?.hasAttribute("pending") || tab?.hasAttribute("discarded")) {
      tab.removeAttribute("pending");
      tab.removeAttribute("discarded");
      tab.removeAttribute("discarded-skip-on-close");
      this.documentGlobal.gBrowser._tabAttrModified(tab, ["pending", "discarded"]);
    }
    return this.#view;
  }

  /** Calls a view method, tolerating an engine that lacks it. */
  #call(method, ...args) {
    let view = this.#view;
    if (!view) {
      return undefined;
    }
    try {
      if (typeof view[method] !== "function") {
        return undefined;
      }
      return view[method](...args);
    } catch (e) {
      console.error(`nsIZenEngineView.${method}`, e);
      return undefined;
    }
  }

  #read(property, fallback) {
    try {
      let value = this.#view?.[property];
      return value === undefined ? fallback : value;
    } catch (e) {
      return fallback;
    }
  }

  // dhyana: engines composited by Gecko (nsIZenEngineSurface) push their
  // frames from C++ straight into these canvases.
  #attachSurface() {
    let view = this.#view;
    if (!Ci.nsIZenEngineSurface || !(view instanceof Ci.nsIZenEngineSurface)) {
      return;
    }
    let canvases = [".zen-engine-surface", ".zen-engine-popup"].map(sel => {
      let canvas = this.querySelector(sel);
      canvas.getContext("bitmaprenderer");
      return canvas;
    });
    view.attachSurface(...canvases, this.querySelector(".zen-engine-video"));
  }

  /** dhyana: shows the frames instead of the placeholder text, or back. */
  #showSurface(painted) {
    for (let child of this.querySelector(".zen-engine-placeholder")?.children || []) {
      child.hidden = ["canvas", "video"].includes(child.localName)
        ? !painted || child.classList.contains("zen-engine-popup")
        : painted;
    }
  }

  // dhyana: nsIZenEngineLifecycleDelegate. The engine process behind the tab is
  // gone; the view is dead, and reload() starts a new one.
  onCrashed(reason) {
    let view = this.#view;
    if (!view) {
      return;
    }
    this.#history.freeze(); // dhyana: keep the history for the reload
    this.#closeUI("crashed"); // dhyana
    this.#view = null;
    this.#delegate?.detach();
    this.#delegate = null;
    try {
      view.close();
    } catch (e) {}
    gZenEngineManager.releaseView(this.#viewEngine);
    this.#crashed = true;
    this.#dropAutofill(); // dhyana
    this.#firstPaint = false;
    this.#lastSize = null;
    if (this.#loading) {
      this.#loading = false;
      this.isNavigating = false;
      this.#notifyState(STATE_STOP | TOP_LEVEL_LOAD, Cr.NS_ERROR_FAILURE);
    }
    this.#pendingURL = null;
    this.#errorText = "This tab crashed. Reload to open it again.";
    this.#showSurface(false);
    this.#updatePlaceholder();
    this.#tab?.toggleAttribute("crashed", true);
    this.dispatchEvent(
      new this.documentGlobal.CustomEvent("ZenEngineCrashed", {
        bubbles: true,
        detail: { reason },
      })
    );
  }

  // dhyana: nsIZenEngineLifecycleDelegate. The page called window.close().
  onCloseRequested() {
    if (this.extensionPopup) {
      this.extensionPopup.onClose();
      return;
    }
    let tab = this.#tab;
    if (tab) {
      this.documentGlobal.gBrowser.removeTab(tab, { animate: true });
    }
  }

  // dhyana: nsIZenEngineContextMenuDelegate. The page asked for its context
  // menu; ZenEngineContextMenu shows it and answers through
  // contextMenuCommand().
  onContextMenu(menu) {
    ChromeUtils.importESModule(CONTEXT_MENU_MODULE).showEngineContextMenu(
      this,
      menu
    );
  }

  onContextMenuClosed(requestId) {
    ChromeUtils.importESModule(CONTEXT_MENU_MODULE).closeEngineContextMenu(
      this,
      requestId
    );
  }

  // dhyana: nsIZenEngineDeviceChooserDelegate. The page asked for a device
  // (WebUSB, WebHID, Web Serial, Web Bluetooth); ZenEngineDeviceChooser shows
  // the picker and answers through deviceChooserReply().
  onDeviceChooser(chooser) {
    ChromeUtils.importESModule(DEVICE_CHOOSER_MODULE).showDeviceChooser(
      this,
      chooser
    );
  }

  onDeviceChooserUpdate(update) {
    ChromeUtils.importESModule(DEVICE_CHOOSER_MODULE).updateDeviceChooser(
      this,
      update
    );
  }

  onDeviceChooserClosed(requestId) {
    ChromeUtils.importESModule(DEVICE_CHOOSER_MODULE).closeDeviceChooser(
      this,
      requestId
    );
  }

  // dhyana: answers a device chooser (nsIZenEngineSurface).
  deviceChooserReply(requestId, action, optionId = 0) {
    try {
      this.#view
        ?.QueryInterface(Ci.nsIZenEngineSurface)
        .deviceChooserReply(requestId, action, optionId);
    } catch (e) {
      console.error("deviceChooserReply", e);
    }
  }

  // dhyana: nsIZenEngineUIDelegate. ZenEngineUI handles the message.
  onUIMessage(json) {
    this.#uiUsed = true;
    ChromeUtils.importESModule(UI_MODULE).gZenEngineUI.receive(this, json);
  }

  /** dhyana: what the find bar talks to (see findbar-js.patch). */
  #finder = null;
  get finder() {
    return (this.#finder ??= new (ChromeUtils.importESModule(
      "resource:///modules/zen/enginetabs/ZenEngineFinder.sys.mjs"
    ).ZenEngineFinder)(this));
  }

  /** dhyana: whether the engine has the browser UI channel. */
  get uiSupported() {
    return (
      !!Ci.nsIZenEngineUIChannel &&
      this.#view instanceof Ci.nsIZenEngineUIChannel &&
      this.#view.uiSupported
    );
  }

  /** dhyana: sends {type, ...body} to the engine; false if it can't. */
  sendUIMessage(type, body = {}) {
    if (!this.uiSupported) {
      return false;
    }
    try {
      this.#view.sendUIMessage(JSON.stringify({ ...body, type }));
      return true;
    } catch (e) {
      console.error(`sendUIMessage(${type})`, e);
      return false;
    }
  }

  // dhyana: takes down the UI that belongs to the page or the view.
  #closeUI(reason) {
    if (reason === "closed" && this.#browserId) {
      // Gecko does this when a tab's browsing context goes away.
      Services.perms.removeAllForBrowser(this.#browserId);
    }
    if (this.#uiUsed) {
      ChromeUtils.importESModule(UI_MODULE).gZenEngineUI.viewGone(this, reason);
    }
  }

  // dhyana: nsIZenEngineMediaDelegate. The page asked for DRM this engine
  // doesn't have; ZenEngineDrm opens it in Gecko or offers to.
  onEmeBlocked(keySystem, isMainFrame, frameURL) {
    lazy.gZenEngineDrm.onEmeBlocked(this, keySystem, isMainFrame, frameURL);
  }

  // dhyana: nsIZenEngineMedia of the view, or null.
  get #media() {
    let view = this.#view;
    return Ci.nsIZenEngineMedia && view instanceof Ci.nsIZenEngineMedia
      ? view
      : null;
  }

  /**
   * dhyana: the MediaController of the tab's media, where <browser> has
   * browsingContext.mediaController. Null until the page plays something.
   */
  get zenMediaController() {
    return this.#media?.mediaController ?? null;
  }

  // Zen's media card is made when a tab starts to make sound. The sound may
  // be reported before the media session.
  onMediaControllerActivated() {
    if (this.#tab?.hasAttribute("soundplaying")) {
      this.documentGlobal.gZenMediaController?.onAudioPlaybackStarted(this);
    }
  }

  onMediaFocusRequested() {
    let win = this.documentGlobal;
    win.focus();
    win.gZenWorkspaces.switchTabIfNeeded(this.#tab);
  }

  #inPip = false; // dhyana

  get canUsePictureInPicture() {
    return !!this.#media?.pictureInPictureSupported;
  }

  /** For Zen's media card: the playing media is one video that can pop out. */
  get zenMediaCanPip() {
    return !!this.#media?.mediaSessionHasPictureInPicture;
  }

  zenMediaEnterPip() {
    this.#media?.enterPictureInPictureFromMediaSession();
  }

  /** The video at this point (CSS px, relative to the page) pops out. */
  enterPictureInPicture(x, y) {
    this.#media?.enterPictureInPicture(x, y);
  }

  onPictureInPictureChange(active, playing, width, height) {
    if (active || this.#inPip) {
      this.#inPip = active;
      lazy.gZenEnginePip.onChange(
        this,
        this.#media,
        active,
        playing,
        width,
        height
      );
    }
  }

  /** dhyana: text was typed into the current page (it would be lost). */
  userTypedInPage = false;

  // dhyana: nsIZenEngineAutofillDelegate, passwords and autofill.
  onAutofillEvent(...args) {
    if (!this.mDestroyed) {
      this.#autofill ??= new (ChromeUtils.importESModule(
        AUTOFILL_MODULE
      ).ZenEngineAutofill)(this);
      this.#autofill.onEvent(...args);
    }
  }

  #dropAutofill() {
    this.#autofill?.destroy();
    this.#autofill = null;
  }

  /** When the user last clicked or typed in the page (ChromeUtils.now()). */
  get lastUserInputTime() {
    return this.#lastUserInput;
  }

  noteUserInput() {
    this.#lastUserInput = ChromeUtils.now();
  }

  /** The page's box in the window, CSS px. */
  get contentRect() {
    return this.#content.getBoundingClientRect();
  }

  // As <browser>: AutoCompleteParent uses these.
  get autoCompletePopup() {
    return this.ownerDocument.getElementById("PopupAutoComplete");
  }

  constrainPopup(popup) {
    let win = this.documentGlobal;
    let { left, top, width, height } = this.getBoundingClientRect();
    popup.setConstraintRect(
      new win.DOMRect(
        left + win.mozInnerScreenX,
        top + win.mozInnerScreenY,
        width,
        height
      )
    );
  }

  // dhyana: the refresh rate of the screen the window is on (Hz; 0 unknown).
  #screenRefreshRate() {
    try {
      let win = this.documentGlobal;
      return Cc["@mozilla.org/gfx/screenmanager;1"]
        .getService(Ci.nsIScreenManager)
        .screenForRect(win.screenX, win.screenY, win.outerWidth, win.outerHeight)
        .refreshRate;
    } catch {
      return 0;
    }
  }

  // dhyana: Chrome DevTools, docked in this element (ZenEngineDevTools).
  get canShowDevTools() {
    return (
      !!Ci.nsIZenEngineSurface &&
      this.#view instanceof Ci.nsIZenEngineSurface &&
      this.#view.devToolsSupported
    );
  }

  /** @param {object} [opts] {x, y} to inspect (CSS px), inspectMode */
  showDevTools(opts) {
    if (!this.canShowDevTools) {
      return false;
    }
    this.#devToolsUsed = true;
    return ChromeUtils.importESModule(DEVTOOLS_MODULE).showEngineDevTools(this, opts);
  }

  toggleDevTools(opts) {
    if (!this.canShowDevTools) {
      return false;
    }
    this.#devToolsUsed = true;
    return ChromeUtils.importESModule(DEVTOOLS_MODULE).toggleEngineDevTools(this, opts);
  }

  /**
   * dhyana: a picture of the part of the page that is shown, which Gecko has
   * no document for.
   *
   * @param {number} scale - Device pixels per CSS pixel.
   * @returns {Promise<ImageBitmap>}
   */
  drawPage(scale) {
    let { x, y, width, height } = this.#content.getBoundingClientRect();
    let win = this.documentGlobal;
    return win.browsingContext.currentWindowGlobal.drawSnapshot(
      new win.DOMRect(x, y, width, height),
      scale,
      "rgb(255,255,255)"
    );
  }

  /**
   * dhyana: draws the page as it was last seen, also of a hidden tab.
   *
   * @param {HTMLCanvasElement} canvas - One without a context.
   * @returns {boolean} False if there is nothing to draw.
   */
  drawThumbnail(canvas) {
    let view = this.#view;
    if (!Ci.nsIZenEngineSurface || !(view instanceof Ci.nsIZenEngineSurface)) {
      return false;
    }
    canvas.getContext("bitmaprenderer");
    return view.copyFrame(canvas);
  }

  closeDevTools() {
    if (this.#devToolsUsed) {
      ChromeUtils.importESModule(DEVTOOLS_MODULE).closeEngineDevTools(this);
    }
  }

  /** F12, Ctrl+Shift+I, Ctrl+Shift+C (Cmd+Alt+I/C on macOS) on a Blink tab
   * open Chrome DevTools; Firefox's toolbox can't inspect it. Gecko tabs
   * keep Firefox DevTools. */
  static #closingWindows = new WeakSet();

  /**
   * dhyana: closes the pages with their window. Tabbrowser only destroys the
   * browsers of tabs that close, and a view outlives its element: the page
   * would run on, and the engine with it.
   */
  static #closeViewsWith(win) {
    if (nsZenEngineBrowser.#closingWindows.has(win)) {
      return;
    }
    nsZenEngineBrowser.#closingWindows.add(win);
    win.addEventListener(
      "unload",
      () => {
        for (let browser of win.document.querySelectorAll("zen-engine-browser")) {
          try {
            browser.destroy();
          } catch (e) {
            console.error(e);
          }
        }
      },
      { once: true }
    );
  }

  static #buttonWindows = new WeakSet();

  /** dhyana: see #hideGeckoButtons. */
  static #hideGeckoButtonsIn(win) {
    if (nsZenEngineBrowser.#buttonWindows.has(win) || !win.gBrowser) {
      return;
    }
    nsZenEngineBrowser.#buttonWindows.add(win);
    win.gBrowser.tabContainer.addEventListener("TabSelect", () => {
      let browser = win.gBrowser.selectedBrowser;
      if (browser.isZenEngineBrowser) {
        browser.#hideGeckoButtons();
      }
    });
  }

  /**
   * dhyana: the URL bar's buttons for things only Gecko pages have. Gecko
   * updates them by asking the page, so those of the tab before would stay.
   */
  #hideGeckoButtons() {
    let doc = this.ownerDocument;
    for (let id of [
      "reader-mode-button",
      "menu_readerModeItem",
      "picture-in-picture-button",
      "translations-button",
    ]) {
      let element = doc.getElementById(id);
      if (element) {
        element.hidden = true;
      }
    }
    doc
      .getElementById("key_toggleReaderMode")
      ?.toggleAttribute("disabled", true);
  }

  static #installDevToolsKeys(win) {
    if (nsZenEngineBrowser.#devToolsKeyWindows.has(win)) {
      return;
    }
    nsZenEngineBrowser.#devToolsKeyWindows.add(win);
    win.addEventListener(
      "keydown",
      event => {
        let browser = win.gBrowser?.selectedBrowser;
        // Blink tabs keep the keys even when the host lacks DevTools: the
        // toolbox would inspect the empty placeholder.
        if (
          !browser?.isZenEngineBrowser ||
          !Ci.nsIZenEngineSurface ||
          !(browser.engineView instanceof Ci.nsIZenEngineSurface)
        ) {
          return;
        }
        let mac = AppConstants.platform === "macosx";
        let accel = mac
          ? event.metaKey && event.altKey && !event.ctrlKey
          : event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey;
        let key = event.key.toLowerCase();
        let plainF12 =
          event.key === "F12" &&
          !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey;
        let opts;
        if (plainF12 || (accel && key === "i")) {
          opts = {};
        } else if (
          accel &&
          key === "c" &&
          // Zen has another use for it, until DevTools is open.
          (browser.engineView.devTools ||
            !Services.zen.findShortcut(event)?.closest("#zenKeyset"))
        ) {
          opts = { inspectMode: true };
        } else {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) {
          browser.toggleDevTools(opts);
        }
      },
      true
    );
  }

  /** The page's own box: the placeholder, not DevTools next to it. */
  get #content() {
    return this.querySelector(":scope > .zen-engine-placeholder") || this;
  }

  // dhyana: buttons the engine saw go down and not up yet, and where.
  #buttonsDown = new Set();
  #lastPoint = [0, 0];

  #trackButtons(event) {
    this.#lastPoint = this.#point(event);
    if (event.type === "mousedown") {
      this.#buttonsDown.add(event.button);
    } else if (event.type === "mouseup") {
      this.#buttonsDown.delete(event.button);
    }
  }

  #releaseButtons() {
    for (let button of this.#buttonsDown) {
      this.#call("sendMouse", "mouseup", ...this.#lastPoint, button, 0, 1);
    }
    this.#buttonsDown.clear();
  }

  // dhyana: answers a context menu request (nsIZenEngineSurface).
  contextMenuCommand(requestId, command, arg = "") {
    try {
      this.#view
        ?.QueryInterface(Ci.nsIZenEngineSurface)
        .contextMenuCommand(requestId, command, arg);
    } catch (e) {
      console.error("contextMenuCommand", e);
    }
    // The engine raised the menu on mousedown and the popup took the mouseup:
    // release the buttons now that the menu is answered.
    this.#releaseButtons();
  }

  #updateSize() {
    if (!this.#view || !this.isConnected) {
      return;
    }
    let rect = this.#content.getBoundingClientRect(); // dhyana
    let dpr = this.documentGlobal.devicePixelRatio || 1;
    let size = `${rect.width}x${rect.height}@${dpr}`;
    if (size === this.#lastSize || !rect.width || !rect.height) {
      return;
    }
    this.#lastSize = size;
    let { width, height, style } = wholePixelSize(rect, dpr); // dhyana
    for (let selector of [".zen-engine-surface", ".zen-engine-video"]) {
      this.querySelector(selector).style.cssText += style;
    }
    this.#call("setSize", width, height, dpr);
  }

  // The tab's "muted" attribute is the source of truth for muting, the same
  // as for Gecko tabs (tab.toggleMuteAudio flips it).
  #observeTab() {
    let tab = this.documentGlobal.gBrowser?.getTabForBrowser(this);
    if (!tab || tab === this.#observedTab) {
      return;
    }
    this.#tabObserver?.disconnect();
    this.#observedTab = tab;
    this.#tabObserver = new this.documentGlobal.MutationObserver(() =>
      this.#syncMuted()
    );
    this.#tabObserver.observe(tab, { attributeFilter: ["muted"] });
    this.#syncMuted();
  }

  #syncMuted() {
    let muted = !!this.#observedTab?.hasAttribute("muted");
    if (muted !== this.#muted) {
      this.#muted = muted;
      this.#call("setMuted", muted);
    }
  }

  get #tab() {
    return this.documentGlobal.gBrowser?.getTabForBrowser(this) || null;
  }

  // Placeholder content area
  // ------------------------

  #updatePlaceholder() {
    let engine = this.querySelector(".zen-engine-placeholder-engine");
    if (!engine) {
      return;
    }
    engine.textContent = gZenEngineManager.displayName(this.zenEngine);
    let url = this.#pendingURL || this.#currentURI?.spec || "";
    this.querySelector(".zen-engine-placeholder-url").textContent =
      url === "about:blank" ? "" : url;
    let status = this.#errorText || (this.#loading ? "Loading…" : "");
    this.querySelector(".zen-engine-placeholder-status").textContent = status;
  }

  // Input
  // -----

  #attachInput() {
    let target = this.querySelector(".zen-engine-placeholder");
    this.#inputHandler = event => this.#onInput(event);
    for (let type of [
      "mousedown",
      "mouseup",
      "mousemove",
      "contextmenu",
      "wheel",
      "keydown",
      "keyup",
      // dhyana
      "mouseleave",
      "dragenter",
      "dragover",
      "dragleave",
      "drop",
      "dragend",
    ]) {
      target.addEventListener(type, this.#inputHandler);
    }
    // dhyana: capturing, for the IME field inside.
    target.addEventListener("focus", this.#inputHandler, true);
    target.addEventListener("blur", this.#inputHandler, true);
  }

  /** nsIZenEngineView.MODIFIER_* bits for a DOM event. */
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

  /** CSS pixels relative to the element, as nsIZenEngineView expects. */
  #point(event) {
    let rect = this.#content.getBoundingClientRect(); // dhyana
    return [event.clientX - rect.left, event.clientY - rect.top];
  }

  // Keys the browser keeps for itself, even while an engine tab is focused.
  #isBrowserShortcut(event) {
    // dhyana: the page goes first when the engine returns what it didn't use.
    if (this.uiSupported) {
      return lazy.gZenEngineKeys.isReserved(event);
    }
    let accel =
      AppConstants.platform === "macosx" ? event.metaKey : event.ctrlKey;
    if (accel || event.altKey || event.metaKey) {
      // Editing shortcuts go to the page; other accelerators stay with the
      // browser (Ctrl+T, Ctrl+W, Ctrl+L, Zen's shortcuts, …).
      return !(
        accel &&
        !event.altKey &&
        ["a", "c", "v", "x", "z", "y"].includes(event.key.toLowerCase())
      );
    }
    return ["F5", "F6", "F7", "F11", "F12"].includes(event.key);
  }

  #onInput(event) {
    if (!this.#view || typeof Ci.nsIZenEngineView === "undefined") {
      return;
    }
    switch (event.type) {
      case "mousedown":
      case "mouseup":
      case "mousemove": {
        if (event.type === "mousedown") {
          this.#userInteracted = true; // dhyana
          this.lastInteraction = ChromeUtils.now(); // dhyana
          this.noteUserInput(); // dhyana
          this.focus();
          if (event.button === 0) {
            // dhyana: selecting text goes on past the edge of the page.
            this.#content.setCaptureAlways(true);
          }
        }
        this.#trackButtons(event); // dhyana
        this.lastMouseScreenPoint = [event.screenX, event.screenY]; // dhyana
        let button =
          event.type === "mousemove" && !event.buttons
            ? Ci.nsIZenEngineView.BUTTON_NONE
            : event.button;
        this.#call(
          "sendMouse",
          event.type,
          ...this.#point(event),
          button,
          this.#modifiers(event),
          event.type === "mousemove" ? 0 : event.detail || 1
        );
        break;
      }
      case "contextmenu":
        // The engine got the right-button press; it shows its own menu.
        event.preventDefault();
        break;
      case "wheel":
        this.#call(
          "sendWheel",
          ...this.#point(event),
          event.deltaX,
          event.deltaY,
          event.deltaMode,
          this.#modifiers(event)
        );
        event.preventDefault();
        break;
      case "mouseleave": // dhyana
        this.#call(
          "sendMouse",
          "mouseleave",
          ...this.#point(event),
          Ci.nsIZenEngineView.BUTTON_NONE,
          this.#modifiers(event),
          0
        );
        break;
      case "dragenter": // dhyana
      case "dragover":
      case "dragleave":
      case "drop":
      case "dragend":
        if (this.uiSupported) {
          lazy.gZenEngineDrag.onEvent(this, event, this.#point(event));
        }
        break;
      case "keydown":
      case "keyup": {
        // dhyana: the IME has it, or the page has seen it (keyUnhandled).
        if (
          this.replayingKey ||
          (this.imeTarget &&
            (event.isComposing ||
              event.keyCode === event.DOM_VK_PROCESSKEY ||
              event.key === "Dead"))
        ) {
          return;
        }
        let modifierKey = ["Control", "Shift", "Alt", "Meta", "AltGraph"] // dhyana
          .includes(event.key);
        let shortcut = // dhyana
          !modifierKey &&
          (event.ctrlKey ||
            event.altKey ||
            event.metaKey ||
            /^(F\d+|Escape)$/.test(event.key));
        if (
          event.defaultPrevented ||
          (modifierKey && !this.uiSupported && event.key !== "Shift") ||
          (shortcut && this.#isBrowserShortcut(event))
        ) {
          return;
        }
        // dhyana: the autofill popup takes arrows, Enter, Escape.
        this.noteUserInput();
        if (this.#autofill?.handleKey(event)) {
          event.preventDefault();
          return;
        }
        if (
          shortcut &&
          event.type === "keydown" &&
          this.uiSupported &&
          !this.#isEditingKey(event)
        ) {
          lazy.gZenEngineKeys.sent(this, event); // dhyana
        }
        this.#userInteracted = true; // dhyana
        this.lastInteraction = ChromeUtils.now(); // dhyana
        // Printable keys carry their text on keydown; there is no separate
        // keypress.
        let text =
          event.type === "keydown" &&
          event.key.length === 1 &&
          !event.ctrlKey &&
          !event.metaKey
            ? event.key
            : "";
        this.userTypedInPage ||= !!text; // dhyana
        // dhyana: quick find may want it, or has it already.
        if (
          text &&
          !shortcut &&
          this.uiSupported &&
          !this.imeTarget &&
          lazy.gZenEngineKeys.typed(this, event)
        ) {
          event.preventDefault();
          return;
        }
        this.#call(
          "sendKey",
          event.type,
          event.key,
          event.code,
          event.keyCode,
          text,
          this.#modifiers(event),
          event.repeat
        );
        // Keep keys we forwarded from also reaching chrome (Space would
        // scroll nothing, Backspace would navigate back, …).
        // Alt alone still opens Firefox's menu bar.
        if (event.type === "keydown" && !modifierKey) {
          event.preventDefault();
        }
        break;
      }
      case "focus":
      case "blur":
        // dhyana: not when it moves between the page and its IME field.
        if (!this.#content.contains(event.relatedTarget)) {
          this.#call("setFocus", event.type === "focus");
        }
        break;
    }
  }

  /** dhyana: a click for the user (link hints), in the page's CSS pixels as
   * the engine knows them. */
  clickAt(x, y, button) {
    this.#userInteracted = true;
    this.lastInteraction = ChromeUtils.now();
    this.noteUserInput();
    let { BUTTON_NONE } = Ci.nsIZenEngineView;
    this.#call("sendMouse", "mousemove", x, y, BUTTON_NONE, 0, 0);
    this.#call("sendMouse", "mousedown", x, y, button, 0, 1);
    this.#call("sendMouse", "mouseup", x, y, button, 0, 1);
  }

  // dhyana: editing the page; Gecko's own command would act on its UI.
  #isEditingKey(event) {
    return (
      !event.altKey &&
      !event.shiftKey &&
      ["a", "c", "v", "x", "z", "y"].includes(event.key.toLowerCase())
    );
  }

  /** dhyana: the page drags something. Returns where the button went down, in
   * the window's CSS pixels, or null if it is up again. The engine has ended
   * its own press. */
  startEngineDrag() {
    if (!this.#buttonsDown.delete(0)) {
      return null;
    }
    let rect = this.#content.getBoundingClientRect();
    return [this.#lastPoint[0] + rect.left, this.#lastPoint[1] + rect.top];
  }

  /** dhyana: ZenEngineIME's field, while the page has a text field focused. */
  imeTarget = null;
  /** dhyana: ZenEngineKeys is giving a key back to Gecko. */
  replayingKey = false;

  focus() {
    let target =
      this.imeTarget || this.querySelector(".zen-engine-placeholder");
    if (target) {
      target.focus();
    } else {
      super.focus();
    }
  }

  // Web progress plumbing
  // ---------------------

  get webProgress() {
    return this.#webProgress;
  }

  addProgressListener(listener, mask) {
    this.#webProgress.addProgressListener(listener, mask);
  }

  removeProgressListener(listener) {
    this.#webProgress.removeProgressListener(listener);
  }

  get isLoadingDocument() {
    return this.#loading;
  }

  /** A real, unopened channel: listeners QueryInterface it to nsIChannel. */
  #makeRequest(spec) {
    let uri = toURI(spec) || BLANK_URI;
    try {
      return lazy.NetUtil.newChannel({ uri, loadUsingSystemPrincipal: true });
    } catch (e) {
      return {
        name: uri.spec,
        URI: uri,
        originalURI: uri,
        status: Cr.NS_OK,
        QueryInterface: ChromeUtils.generateQI(["nsIRequest", "nsIChannel"]),
      };
    }
  }

  #notifyState(flags, status = Cr.NS_OK) {
    let spec = this.#pendingURL || this.#currentURI.spec;
    this.#webProgress.notify(
      "onStateChange",
      this.#makeRequest(spec),
      flags,
      status
    );
  }

  #updateBackForwardCommands() {
    let win = this.documentGlobal;
    if (win.gBrowser?.selectedBrowser === this) {
      win.UpdateBackForwardCommands?.(win.gBrowser.webNavigation);
    }
  }

  // nsIZenEngineViewDelegate (forwarded by ZenEngineViewDelegate)
  // --------------------------------------------------------------

  onFirstPaint() {
    this.#firstPaint = true;
    this.#showSurface(true); // dhyana
    this.dispatchEvent(
      new this.documentGlobal.CustomEvent("ZenEngineFirstPaint", { bubbles: true })
    );
  }

  onLoadingStateChanged(loading, canGoBack, canGoForward) {
    this.#canGoBack = !!canGoBack;
    this.#canGoForward = !!canGoForward;
    if (loading && !this.#loading) {
      this.#loading = true;
      this.#errorText = null;
      this.isNavigating = true;
      this.#notifyState(STATE_START | TOP_LEVEL_LOAD);
    } else if (!loading && this.#loading) {
      this.#loading = false;
      this.isNavigating = false;
      this.#notifyState(STATE_STOP | TOP_LEVEL_LOAD);
      this.#pendingURL = null;
      this.#notifySecurity();
      this.#history.persist(); // dhyana
    }
    this.#updatePlaceholder();
    this.#updateBackForwardCommands();
    this.dispatchEvent(
      new this.documentGlobal.CustomEvent("ZenEngineLoadingStateChanged", {
        bubbles: true,
        detail: { loading: !!loading },
      })
    );
  }

  onURLChanged(url, isSameDocument) {
    let uri = toURI(url) || BLANK_URI;
    this.#currentURI = uri;
    this.#principalCache = null;
    if (!isSameDocument) {
      this.#userInteracted = false; // dhyana
      this.lastInteraction = -Infinity; // dhyana
      if (this.#uiUsed) {
        ChromeUtils.importESModule(UI_MODULE).gZenEngineUI.navigated(this);
      }
      this.#autofill?.closePopup(); // dhyana
      this.#documentURI = uri;
      this.#title = "";
      this.userTypedInPage = false; // dhyana
    }
    this.#history.onURLChanged(isSameDocument); // dhyana
    let flags = isSameDocument ? LOCATION_CHANGE_SAME_DOCUMENT : 0;
    let request = isSameDocument ? null : this.#makeRequest(uri.spec);
    this.#webProgress.notify("onLocationChange", request, uri, flags);
    if (this.documentGlobal.gBrowser?.selectedBrowser === this) {
      this.#hideGeckoButtons(); // dhyana: it may have taken a Gecko tab's place
    }
    this.#updatePlaceholder();
    this.#updateBackForwardCommands();
    this.#history.persist(); // dhyana
    // dhyana: a link led to a site that needs DRM.
    if (!isSameDocument && lazy.gZenEngineDrm.redirect(this, uri)) {
      this.stop();
    }
  }

  onTitleChanged(title) {
    this.#title = title || "";
    this.#history.persist(); // dhyana
    this.dispatchEvent(
      new this.documentGlobal.Event("pagetitlechanged", { bubbles: true })
    );
  }

  onFaviconChanged(urls) {
    let list = Array.isArray(urls) ? urls : Array.from(urls || []);
    let url = list.find(Boolean);
    let tab = this.#tab;
    if (!tab) {
      return;
    }
    let gBrowser = this.documentGlobal.gBrowser;
    if (!url) {
      gBrowser.setIcon(tab, "");
      return;
    }
    if (/^(data|chrome|resource|about):/.test(url)) {
      gBrowser.setIcon(tab, url);
      return;
    }
    // Tabs only show local icons, so fetch remote ones into a data: URI.
    this.#fetchIcon(url)
      .then(dataURL => {
        if (dataURL && this.#tab === tab) {
          gBrowser.setIcon(tab, dataURL, url);
        }
      })
      .catch(() => {});
  }

  async #fetchIcon(url) {
    // dhyana: in the tab's container, and in memory for private windows.
    return /^https?:/.test(url)
      ? lazy.gZenEnginePrivacy.fetchIcon(this, url)
      : null;
  }

  onLoadProgress(progress) {
    let value = Math.round(Math.max(0, Math.min(1, progress)) * 100);
    this.#webProgress.notify(
      "onProgressChange",
      this.#makeRequest(this.#pendingURL || this.#currentURI.spec),
      value,
      100,
      value,
      100
    );
  }

  onLoadError(code, url, text) {
    this.#errorText = text || `Couldn't load ${url || "the page"} (${code}).`;
    if (this.#loading) {
      this.#loading = false;
      this.isNavigating = false;
      this.#notifyState(STATE_STOP | TOP_LEVEL_LOAD, Cr.NS_ERROR_FAILURE);
      this.#pendingURL = null;
    }
    this.#updatePlaceholder();
  }

  onCursorChanged(cursor) {
    let target = this.querySelector(".zen-engine-placeholder");
    if (target) {
      target.style.cursor = cursor || "";
    }
  }

  onStatusMessage(text) {
    let win = this.documentGlobal;
    if (win.gBrowser?.selectedBrowser === this) {
      win.XULBrowserWindow?.setOverLink(text || "");
    }
  }

  onAudioStateChanged(playing) {
    let tab = this.#tab;
    if (!tab || tab.hasAttribute("soundplaying") == !!playing) {
      return;
    }
    tab.toggleAttribute("soundplaying", !!playing);
    this.documentGlobal.gBrowser._tabAttrModified(tab, ["soundplaying"]);
  }

  /**
   * Popups and target=_blank open as a new tab in the same engine, next to
   * this one. The engine is told "deny" because the browser opened the tab
   * itself.
   * (window.opener doesn't survive this yet.)
   *
   * @param {{url: string, disposition: string, userGesture: boolean}} req
   */
  async onNewWindowRequest(req) {
    let url = req?.url;
    if (this.extensionPopup) {
      this.extensionPopup.onNewWindow(req);
      return "deny";
    }
    let gBrowser = this.documentGlobal.gBrowser;
    let tab = this.#tab;
    if (
      !url ||
      !gBrowser ||
      !tab ||
      (/^chrome-extension:/i.test(url) &&
        !lazy.gZenEngineExtensions.pageCanOpen(this, url))
    ) {
      return "deny";
    }
    lazy.gZenEngineRouter.openTab(this.documentGlobal, url, this.zenEngine, {
      userContextId: this.userContextId,
      ownerTab: tab,
      inBackground: /background/i.test(req.disposition || ""),
      relatedToCurrent: true,
      triggeringPrincipal: Services.scriptSecurityManager.createNullPrincipal({
        userContextId: this.userContextId,
      }),
    });
    return "deny";
  }

  // MozBrowser: navigation
  // ----------------------

  #canLoad(uri) {
    return (
      uri &&
      (ENGINE_SCHEMES.has(uri.scheme) ||
        uri.spec === "about:blank" ||
        (uri.scheme === "chrome-extension" &&
          this.zenEngine === "blink" &&
          lazy.gZenEngineExtensions.canLoad(uri)))
    );
  }

  /**
   * @param {nsIURI|string} uri
   * @param {object} [params] loadURIOptions; only the URL is used for now
   */
  loadURI(uri, params = {}) {
    let target = toURI(uri);
    if (!target) {
      throw new Components.Exception(
        "Invalid URI",
        Cr.NS_ERROR_MALFORMED_URI
      );
    }
    this.#startedLoadSinceTyping = true;
    if (!this.#canLoad(target)) {
      this.#errorText = `${target.scheme}: pages can't open in ${gZenEngineManager.displayName(this.zenEngine)}.`;
      this.#updatePlaceholder();
      return;
    }
    if (target.spec === "about:blank") {
      this.#pendingURL = null;
      this.onURLChanged("about:blank", false);
      return;
    }
    if (lazy.gZenEngineDrm.redirect(this, target)) {
      return; // dhyana: the tab reopens in Gecko.
    }
    this.#pendingURL = target.spec;
    this.#errorText = null;
    this.#updatePlaceholder();
    if (this.#view) {
      this.#call("loadURI", target.spec);
    } else {
      // Loads again once the view exists (see #ensureView).
      this.#ensureView();
    }
    void params;
  }

  fixupAndLoadURIString(uriString, params = {}) {
    let flags = Ci.nsIURIFixup.FIXUP_FLAG_NONE;
    let loadFlags = params.loadFlags || 0;
    if (loadFlags & Ci.nsIWebNavigation.LOAD_FLAGS_ALLOW_THIRD_PARTY_FIXUP) {
      flags |= Ci.nsIURIFixup.FIXUP_FLAG_ALLOW_KEYWORD_LOOKUP;
    }
    if (loadFlags & Ci.nsIWebNavigation.LOAD_FLAGS_FIXUP_SCHEME_TYPOS) {
      flags |= Ci.nsIURIFixup.FIXUP_FLAG_FIX_SCHEME_TYPOS;
    }
    if (this.isPrivate) {
      flags |= Ci.nsIURIFixup.FIXUP_FLAG_PRIVATE_CONTEXT;
    }
    let uri;
    try {
      uri = Services.uriFixup.getFixupURIInfo(uriString, flags).preferredURI;
    } catch (e) {
      uri = toURI(uriString);
    }
    this.loadURI(uri || uriString, params);
  }

  goBack() {
    this.#startedLoadSinceTyping = true;
    this.#history.goBack(); // dhyana
  }

  goForward() {
    this.#startedLoadSinceTyping = true;
    this.#history.goForward(); // dhyana
  }

  reload() {
    if (this.#crashed) {
      return this.#reloadCrashed(); // dhyana
    }
    this.#history.expectReload(); // dhyana
    this.#call("reload", false);
  }

  reloadWithFlags(flags = 0) {
    let bypass = !!(
      flags &
      (Ci.nsIWebNavigation.LOAD_FLAGS_BYPASS_CACHE |
        Ci.nsIWebNavigation.LOAD_FLAGS_BYPASS_PROXY)
    );
    if (this.#crashed) {
      return this.#reloadCrashed(); // dhyana
    }
    this.#history.expectReload(); // dhyana
    this.#call("reload", bypass);
  }

  // dhyana: a crashed tab reloads in a new view (and engine process).
  #reloadCrashed() {
    this.#crashed = false;
    this.#errorText = null;
    this.#tab?.removeAttribute("crashed");
    // The new view loads the current entry; the rest of the history is kept.
    this.#pendingURL = this.#history.freeze()?.url || null;
    this.#ensureView();
  }

  stop() {
    this.#call("stop");
  }

  // dhyana: the logical history (ZenEngineHistory), which also covers
  // entries kept from before the view was created.
  get canGoBack() {
    return this.#history.canGoBack;
  }

  get canGoForward() {
    return this.#history.canGoForward;
  }

  // The back button's long-press menu and "skip unvisited entries" logic
  // use this; engines don't track user interaction per entry.
  get canGoBackIgnoringUserInteraction() {
    return this.canGoBack;
  }

  gotoIndex(index) {
    let current = this.engineHistory.index;
    let steps = index - current;
    for (; steps < 0; steps++) {
      this.goBack();
    }
    for (; steps > 0; steps--) {
      this.goForward();
    }
  }

  /**
   * The tab's history, { entries: [{ url, title }], index }. Used to rebuild
   * history when switching engines and by session restore.
   */
  get engineHistory() {
    return this.#history.state; // dhyana
  }

  /** dhyana: ZenEngineHistory's internal state, for tests. */
  get zenHistoryDebug() {
    return this.#history.debugState;
  }

  /**
   * dhyana: gives a view-less browser its history. It loads entries[index] and
   * keeps the rest. With whenShown, no view is created until the tab is shown.
   */
  zenRestoreHistory(entries, index, { whenShown = false } = {}) {
    let current = this.#history.rebase(entries, index);
    this.#deferred = whenShown && !this.#view;
    this.#pendingURL = current?.url || null;
    if (current) {
      this.#currentURI = toURI(current.url) || BLANK_URI;
      this.#documentURI = this.#currentURI;
      this.#title = current.title;
      this.#principalCache = null;
    }
    this.#updatePlaceholder();
    if (this.#view && current) {
      this.#call("loadURI", current.url);
    }
  }

  /**
   * dhyana: unloads the tab: closes the view and keeps the history, title and
   * favicon. The view comes back when the tab is shown. Returns false if
   * there was no view.
   */
  zenUnload() {
    let view = this.#view;
    if (!view) {
      return false;
    }
    this.#pendingURL = this.#history.freeze()?.url || null;
    this.#history.persist();
    this.#view = null;
    this.#delegate?.detach();
    this.#delegate = null;
    try {
      view.close();
    } catch (e) {}
    gZenEngineManager.releaseView(this.#viewEngine);
    this.#deferred = true;
    this.#active = false;
    this.#firstPaint = false;
    this.#lastSize = null;
    if (this.#loading) {
      this.#loading = false;
      this.isNavigating = false;
      this.#notifyState(STATE_STOP | TOP_LEVEL_LOAD, Cr.NS_BINDING_ABORTED);
    }
    this.#showSurface(false);
    this.#updatePlaceholder();
    return true;
  }

  /** dhyana: ZenEngineHistory loads a kept entry. */
  zenLoadHistoryEntry(url) {
    this.#startedLoadSinceTyping = true;
    this.#pendingURL = url;
    if (this.#view) {
      this.#call("loadURI", url);
    } else {
      this.#ensureView();
    }
  }

  get webNavigation() {
    let browser = this;
    return {
      get canGoBack() {
        return browser.canGoBack;
      },
      get canGoForward() {
        return browser.canGoForward;
      },
      get currentURI() {
        return browser.currentURI;
      },
      get document() {
        return null;
      },
      get sessionHistory() {
        return null;
      },
      goBack: () => browser.goBack(),
      goForward: () => browser.goForward(),
      reload: flags => browser.reloadWithFlags(flags),
      stop: () => browser.stop(),
      loadURI: (uri, params) => browser.loadURI(uri, params),
      fixupAndLoadURIString: (uri, params) =>
        browser.fixupAndLoadURIString(uri, params),
      QueryInterface: ChromeUtils.generateQI(["nsIWebNavigation"]),
    };
  }

  get userTypedValue() {
    return this.#userTypedValue;
  }

  set userTypedValue(value) {
    this.#userTypedValue = value;
    this.#startedLoadSinceTyping = false;
    this.urlbarChangeTracker.userTyped();
  }

  didStartLoadSinceLastUserTyping() {
    return this.#startedLoadSinceTyping;
  }

  // MozBrowser: state
  // -----------------

  get currentURI() {
    return this.#currentURI;
  }

  get documentURI() {
    return this.#documentURI;
  }

  get contentTitle() {
    return this.#title;
  }

  get contentPrincipal() {
    if (!this.#principalCache) {
      let attrs = {
        userContextId: this.userContextId,
        privateBrowsingId: this.isPrivate ? 1 : 0,
      };
      let uri = this.#currentURI;
      this.#principalCache =
        uri && /^https?$/.test(uri.scheme)
          ? Services.scriptSecurityManager.createContentPrincipal(uri, attrs)
          : Services.scriptSecurityManager.createNullPrincipal(attrs);
    }
    return this.#principalCache;
  }

  get contentPartitionedPrincipal() {
    return this.contentPrincipal;
  }

  // dhyana: how the page was really loaded. Until Blink says so, not secure.
  #securityState = null;
  zenSetSecurityState(state) {
    this.#securityState = state;
    this.#notifySecurity();
  }

  get securityUI() {
    let state = this.#currentURI.schemeIs("https")
      ? STATE_IS_SECURE
      : STATE_IS_INSECURE;
    if (this.zenEngine === "blink" && state === STATE_IS_SECURE) {
      state = this.#securityState ?? STATE_IS_INSECURE;
    }
    let secure = !!(state & STATE_IS_SECURE);
    return {
      state,
      isSecureContext: secure,
      secInfo: null,
    };
  }

  #notifySecurity() {
    this.#webProgress.notify(
      "onSecurityChange",
      null,
      this.securityUI.state
    );
  }

  get documentContentType() {
    return "text/html";
  }

  get characterSet() {
    return "UTF-8";
  }

  get mayEnableCharacterEncodingMenu() {
    return false;
  }

  get isArticle() {
    return false;
  }

  // Browser ids name a top-level browsing context, and engine tabs have
  // none. dhyana: a tab's temporary permissions are stored under this id
  // (SitePermissions). It names no context, so code that looks one up by id
  // must also look for an engine tab (UrlbarParentController).
  #browserId = 0;
  get browserId() {
    return (this.#browserId ||= newBrowserId());
  }

  /** dhyana: for tooltips; CSS px. */
  lastMouseScreenPoint = [0, 0];

  /** dhyana: when the user last clicked or typed in the page. */
  lastInteraction = -Infinity;

  get isRemoteBrowser() {
    return true;
  }

  get remoteType() {
    return this.getAttribute("remoteType") || null;
  }

  get browsingContext() {
    return null;
  }

  get docShell() {
    return null;
  }

  get contentWindow() {
    return null;
  }

  get contentDocument() {
    return null;
  }

  get messageManager() {
    return null;
  }

  get outerWindowID() {
    return 0;
  }

  get innerWindowID() {
    return 0;
  }

  // dhyana: the engine doesn't say whether the page listens to beforeunload.
  // It can only stop a close after the user has interacted with it, so ask
  // the page then, and close other tabs at once.
  get hasBeforeUnload() {
    return this.#userInteracted && !this.mDestroyed && this.uiSupported;
  }

  get hasFirstPaint() {
    return this.#firstPaint;
  }

  get docShellIsActive() {
    return this.#active;
  }

  set docShellIsActive(active) {
    active = !!active;
    if (active === this.#active && !(active && this.#deferred)) {
      return;
    }
    this.#active = active;
    if (!active) {
      this.#autofill?.closePopup(); // dhyana
    }
    this.#call("setActive", active);
    if (active) {
      this.#observeTab();
      if (this.#deferred) {
        this.#ensureView(); // dhyana: a restored or unloaded tab is shown
      }
    }
  }

  get renderLayers() {
    return this.#active;
  }

  set renderLayers(value) {
    this.docShellIsActive = value;
  }

  // The placeholder is drawn by Gecko, so layers are ready whenever the view
  // is active. (Composited engine frames will change this.)
  get hasLayers() {
    return this.#active;
  }

  preserveLayers() {}

  // The tab switcher lowers the process priority of tabs it leaves; engines
  // manage their own priorities through setActive.
  deprioritize() {}

  get fullZoom() {
    return this.#zoom;
  }

  // dhyana: FullZoom keeps the level per site and calls this for each
  // document; ZoomUI listens to the event.
  set fullZoom(level) {
    // ZoomManager resets the one of the two it doesn't use to 1.
    if (this.documentGlobal.ZoomManager.useFullZoom) {
      this.#setZoom(level);
    }
  }

  #setZoom(level) {
    let changed = level !== this.#zoom;
    this.#zoom = level;
    this.#call("setZoom", level);
    if (changed) {
      this.dispatchEvent(
        new this.documentGlobal.Event("FullZoomChange", { bubbles: true })
      );
    }
  }

  /** dhyana: FullZoom reads the site's level once this is set. */
  get mInitialized() {
    return !this.mDestroyed;
  }

  /** dhyana: an nsILoadContext, for content preferences (zoom). */
  get loadContext() {
    return this.isPrivate
      ? Cu.createPrivateLoadContext()
      : Cu.createLoadContext();
  }

  get textZoom() {
    return this.#zoom;
  }

  set textZoom(level) {
    // dhyana: engines have no text-only zoom; this zooms the page.
    if (!this.documentGlobal.ZoomManager.useFullZoom) {
      this.#setZoom(level);
    }
  }

  get audioMuted() {
    return this.#muted;
  }

  mute() {
    this.#muted = true;
    this.#call("setMuted", true);
  }

  unmute() {
    this.#muted = false;
    this.#call("setMuted", false);
  }

  pauseMedia() {}

  // Popup blocking happens inside the engine (onNewWindowRequest).
  popupAndRedirectBlocker = Object.freeze({
    getBlockedPopupCount: () => 0,
    getBlockedPopups: async () => [],
    isRedirectBlocked: () => false,
    sendObserverUpdateBlockedPopupsEvent() {},
    sendObserverUpdateBlockedRedirectEvent() {},
  });

  get isSyntheticDocument() {
    return false;
  }

  unselectedTabHover() {}

  sendMessageToActor() {}

  resumeMedia() {}

  stopMedia() {}

  getTabBrowser() {
    return this.documentGlobal.gBrowser;
  }

  // dhyana: runs the page's beforeunload. Like <browser>, permitUnload()
  // may show "Leave page?" and spins the event loop until it is answered;
  // asyncPermitUnload("dontUnload") only finds out whether it would.
  permitUnload(action = "prompt") {
    let result = null;
    this.asyncPermitUnload(action).then(
      r => (result = r),
      () => (result = { permitUnload: true })
    );
    Services.tm.spinEventLoopUntilOrQuit(
      "zen-engine-browser.mjs:permitUnload",
      () => result || this.documentGlobal.closed
    );
    return result || { permitUnload: true };
  }

  async asyncPermitUnload(action = "prompt") {
    if (!this.hasBeforeUnload || action === "unload") {
      return { permitUnload: true };
    }
    this.#uiUsed = true;
    let { gZenEngineUI } = ChromeUtils.importESModule(UI_MODULE);
    return {
      permitUnload: await gZenEngineUI.checkUnload(this, action === "prompt"),
    };
  }

  getContentBlockingEvents() {
    return 0;
  }

  async getContentBlockingLog() {
    return "{}";
  }

  createAboutBlankDocumentViewer() {}

  construct() {}

  destroy() {
    if (this.mDestroyed) {
      return;
    }
    this.mDestroyed = true;
    this.closeDevTools(); // dhyana
    this.#closeUI("closed"); // dhyana
    // dhyana
    if (this.#inPip) {
      lazy.gZenEnginePip.close(this);
    }
    this.#dropAutofill(); // dhyana
    this.#webProgress.removeAllProgressListeners();
    this.#resizeObserver?.disconnect();
    this.#tabObserver?.disconnect();
    this.#delegate?.detach();
    if (this.#view) {
      this.#call("close");
      this.#view = null;
      gZenEngineManager.releaseView(this.#viewEngine);
    }
  }
}

customElements.define("zen-engine-browser", nsZenEngineBrowser);
