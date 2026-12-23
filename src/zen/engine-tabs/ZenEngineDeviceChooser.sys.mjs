/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The device picker of engine tabs (<zen-engine-browser>): WebUSB, WebHID and
 * Web Bluetooth requestDevice(), Web Serial requestPort(), and the Web
 * Bluetooth requestLEScan() allow/block prompt.
 *
 * The engine enumerates devices, filters them and stores the grant; this
 * panel only shows its live list and answers once through
 * browser.deviceChooserReply() ("select" with an option id, or "cancel").
 * See nsIZenEngineDeviceChooserDelegate.
 *
 * Anchored to the site identity button like a permission prompt. It closes,
 * cancelling, on Escape, a click outside, or a tab switch; the engine closes
 * it when the page navigates (onDeviceChooserClosed).
 *
 * Loaded on the first chooser; one panel per window, built on first use.
 */

const PANEL_ID = "zen-engine-device-chooser";
const FTL = "browser/zen-engine-tabs.ftl";
const STYLESHEET =
  "resource:///modules/zen/enginetabs/zen-engine-device-chooser.css";

const lazy = {};
// Synchronous, so the text is there when the panel opens.
ChromeUtils.defineLazyGetter(lazy, "l10n", () => new Localization([FTL], true));

function text(id, args) {
  return lazy.l10n.formatValueSync(id, args) ?? id;
}

function label(id) {
  let [msg] = lazy.l10n.formatMessagesSync([{ id }]);
  let out = {};
  for (let { name, value } of msg?.attributes || []) {
    out[name] = value;
  }
  return out;
}

/** "https://example.com:8443" -> "example.com:8443"; opaque origins as is. */
function displayOrigin(origin) {
  try {
    let uri = Services.io.newURI(origin);
    if (uri.scheme === "file") {
      return origin;
    }
    return uri.displayHostPort || origin;
  } catch (e) {
    return origin || "?";
  }
}

const OK_LABEL = {
  bluetooth: "zen-engine-device-chooser-pair",
  "bluetooth-scan": "zen-engine-device-chooser-allow",
};
const CANCEL_LABEL = {
  "bluetooth-scan": "zen-engine-device-chooser-block",
};

class DeviceChooserPanel {
  #win;
  #panel = null;
  #els = null;
  /** {browser, requestId, kind, origin, options: Map, state, answered} */
  #current = null;
  /** The request the open panel was opened for. */
  #shown = null;
  /** Open the panel for #current once the old one has hidden. */
  #openWhenHidden = false;

  constructor(win) {
    this.#win = win;
  }

  get panel() {
    return this.#panel;
  }

  get current() {
    return this.#current;
  }

  show(browser, chooser) {
    // A newer request replaces an open one (the engine already closed it if
    // it came from the same tab).
    if (this.#current) {
      this.#finish(this.#current, "cancel");
    }
    let request = {
      browser,
      requestId: chooser.requestId,
      kind: chooser.kind,
      origin: chooser.origin,
      options: new Map(),
      state: chooser,
      answered: false,
    };
    // Like Chrome: a chooser only shows for the tab on screen.
    if (!browser.docShellIsActive || !browser.isConnected) {
      this.#answer(request, "cancel");
      return;
    }
    for (let option of chooser.options || []) {
      request.options.set(option.id, option);
    }
    this.#current = request;
    let panel = this.#ensurePanel();
    // Option ids are per request: don't preselect by the last one's.
    this.#els.list.clearSelection();
    this.#render(request);
    if (panel.state === "closed") {
      this.#open(request);
    } else {
      this.#openWhenHidden = true;
      panel.hidePopup();
    }
  }

  #open(request) {
    this.#shown = request;
    let browser = request.browser;
    let anchor = this.#anchor(browser);
    if (anchor === browser) {
      this.#panel.openPopup(browser, "overlap", 16, 16, false, false);
    } else {
      this.#panel.openPopup(anchor, "bottomleft topleft", 0, 0, false, false);
    }
  }

  update(browser, update) {
    let request = this.#current;
    if (
      !request ||
      request.browser !== browser ||
      request.requestId !== update.requestId
    ) {
      return;
    }
    switch (update.op) {
      case "add":
      case "change":
        request.options.set(update.option.id, update.option);
        break;
      case "remove":
        request.options.delete(update.option.id);
        break;
      case "state":
        request.state = update;
        break;
    }
    this.#render(request);
  }

  close(browser, requestId) {
    let request = this.#current;
    if (request?.browser === browser && request.requestId === requestId) {
      request.answered = true; // the engine dropped it: no answer
      this.#hide(request);
    }
  }

  // Internals

  #anchor(browser) {
    let doc = this.#win.document;
    for (let id of ["identity-icon-box", "identity-box", "urlbar"]) {
      let el = doc.getElementById(id);
      let rect = el?.getBoundingClientRect();
      if (rect?.width && rect?.height) {
        return el;
      }
    }
    return browser;
  }

  #answer(request, action, optionId = 0) {
    if (request.answered) {
      return;
    }
    request.answered = true;
    request.browser.deviceChooserReply(request.requestId, action, optionId);
  }

  #finish(request, action, optionId = 0) {
    this.#answer(request, action, optionId);
    this.#hide(request);
  }

  #hide(request) {
    if (this.#current !== request) {
      return;
    }
    this.#current = null;
    if (this.#shown === request && this.#panel?.state !== "closed") {
      this.#panel.hidePopup();
    }
  }

  #selectedId() {
    let item = this.#els.list.selectedItem;
    return item ? Number(item.value) : 0;
  }

  #onAccept() {
    let request = this.#current;
    if (!request) {
      return;
    }
    if (request.kind === "bluetooth-scan") {
      this.#finish(request, "select");
      return;
    }
    let id = this.#selectedId();
    if (id && request.options.has(id)) {
      this.#finish(request, "select", id);
    }
  }

  #ensurePanel() {
    if (this.#panel) {
      return this.#panel;
    }
    let win = this.#win;
    let doc = win.document;
    try {
      win.windowUtils.loadSheetUsingURIString(
        STYLESHEET,
        win.windowUtils.AUTHOR_SHEET
      );
    } catch (e) {
      console.error("zen-engine-device-chooser.css", e);
    }
    let xul = name => doc.createXULElement(name);
    let html = name => doc.createElementNS("http://www.w3.org/1999/xhtml", name);

    let panel = xul("panel");
    panel.id = PANEL_ID;
    panel.setAttribute("type", "arrow");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("orient", "vertical");
    panel.setAttribute("noautofocus", "false");

    let box = xul("vbox");
    box.className = "zen-device-chooser-body";

    let title = html("h2");
    title.className = "zen-device-chooser-title";
    title.id = `${PANEL_ID}-title`;
    panel.setAttribute("aria-labelledby", title.id);

    let list = xul("richlistbox");
    list.className = "zen-device-chooser-list";
    list.setAttribute("aria-labelledby", title.id);
    list.addEventListener("select", () => this.#updateButtons());
    list.addEventListener("dblclick", event => {
      if (event.target.closest("richlistitem")) {
        this.#onAccept();
      }
    });
    list.addEventListener("keydown", event => {
      if (event.key === "Enter") {
        event.preventDefault();
        this.#onAccept();
      }
    });

    let status = xul("hbox");
    status.className = "zen-device-chooser-status";
    status.setAttribute("align", "center");
    let spinner = html("span");
    spinner.className = "zen-device-chooser-spinner";
    let statusText = html("span");
    statusText.className = "zen-device-chooser-status-text";
    statusText.setAttribute("role", "status");
    let rescan = xul("button");
    rescan.className = "zen-device-chooser-rescan";
    rescan.setAttribute("label", label("zen-engine-device-chooser-rescan").label);
    rescan.addEventListener("command", () => {
      let request = this.#current;
      if (request) {
        request.browser.deviceChooserReply(request.requestId, "rescan", 0);
      }
    });
    status.append(spinner, statusText, rescan);

    let buttons = xul("hbox");
    buttons.className = "zen-device-chooser-buttons panel-footer";
    buttons.setAttribute("pack", "end");
    let cancel = xul("button");
    cancel.className = "zen-device-chooser-cancel";
    cancel.addEventListener("command", () => {
      if (this.#current) {
        this.#finish(this.#current, "cancel");
      }
    });
    let ok = xul("button");
    ok.className = "zen-device-chooser-ok";
    ok.setAttribute("default", "true");
    ok.addEventListener("command", () => this.#onAccept());
    buttons.append(cancel, ok);

    box.append(title, list, status, buttons);
    panel.appendChild(box);

    panel.addEventListener("popuphidden", event => {
      if (event.target !== panel) {
        return;
      }
      let request = this.#shown;
      this.#shown = null;
      if (request) {
        this.#answer(request, "cancel");
        if (this.#current === request) {
          this.#current = null;
        }
      }
      if (this.#openWhenHidden) {
        this.#openWhenHidden = false;
        let next = this.#current;
        if (next && !next.answered && next.browser.docShellIsActive) {
          this.#open(next);
        } else if (next) {
          this.#finish(next, "cancel");
        }
      }
    });
    // Close (cancelling) when the user switches tabs.
    win.gBrowser?.tabContainer.addEventListener("TabSelect", () => {
      if (this.#current) {
        this.#finish(this.#current, "cancel");
      }
    });
    // The engine process went away: the request is gone with it.
    win.addEventListener("ZenEngineCrashed", event => {
      let request = this.#current;
      if (request && event.target === request.browser) {
        request.answered = true;
        this.#hide(request);
      }
    });

    (doc.getElementById("mainPopupSet") || doc.documentElement).appendChild(
      panel
    );
    this.#panel = panel;
    this.#els = { title, list, status, spinner, statusText, rescan, cancel, ok };
    return panel;
  }

  #render(request) {
    let doc = this.#win.document;
    let { title, list, spinner, statusText, rescan, cancel, ok } = this.#els;
    let kind = request.kind;
    title.textContent = text(`zen-engine-device-chooser-title-${kind}`, {
      origin: displayOrigin(request.origin),
    });
    ok.setAttribute(
      "label",
      label(OK_LABEL[kind] || "zen-engine-device-chooser-connect").label
    );
    cancel.setAttribute(
      "label",
      label(CANCEL_LABEL[kind] || "zen-engine-device-chooser-cancel").label
    );

    // Rows, keeping the selection by option id.
    let selected = this.#selectedId();
    // Removing a row does not deselect it.
    list.clearSelection();
    list.replaceChildren();
    for (let option of request.options.values()) {
      let item = doc.createXULElement("richlistitem");
      item.value = String(option.id);
      item.className = "zen-device-chooser-item";
      let name = doc.createXULElement("label");
      name.className = "zen-device-chooser-name";
      name.setAttribute("crop", "end");
      name.setAttribute("flex", "1");
      name.setAttribute("value", option.name);
      item.appendChild(name);
      let extra = [];
      if (option.connected) {
        extra.push(text("zen-engine-device-chooser-connected"));
      } else if (option.paired) {
        extra.push(text("zen-engine-device-chooser-paired"));
      }
      if (extra.length) {
        let note = doc.createXULElement("label");
        note.className = "zen-device-chooser-note";
        note.setAttribute("value", extra.join(" · "));
        item.appendChild(note);
      }
      if (option.signal >= 0) {
        let bars = doc.createElementNS("http://www.w3.org/1999/xhtml", "span");
        bars.className = "zen-device-chooser-signal";
        bars.dataset.level = String(option.signal);
        bars.setAttribute(
          "aria-label",
          text("zen-engine-device-chooser-signal", { level: option.signal })
        );
        for (let i = 1; i <= 4; i++) {
          bars.appendChild(
            doc.createElementNS("http://www.w3.org/1999/xhtml", "span")
          );
        }
        item.appendChild(bars);
      }
      item.setAttribute(
        "aria-label",
        [option.name, ...extra].join(", ")
      );
      list.appendChild(item);
      if (option.id === selected) {
        list.selectedItem = item;
      }
    }
    let scanPrompt = kind === "bluetooth-scan";
    list.disabled = scanPrompt;
    list.hidden = !request.options.size && !scanPrompt;

    // Status line.
    let { adapterOff, scanning, initialized } = request.state;
    let status = "";
    let busy = false;
    if (adapterOff) {
      status = "zen-engine-device-chooser-adapter-off";
    } else if (scanning) {
      status = "zen-engine-device-chooser-scanning";
      busy = true;
    } else if (!initialized && !request.options.size) {
      status = "zen-engine-device-chooser-searching";
      busy = true;
    } else if (!request.options.size) {
      status =
        kind === "serial"
          ? "zen-engine-device-chooser-none-serial"
          : "zen-engine-device-chooser-none";
    }
    statusText.textContent = status ? text(status) : "";
    spinner.hidden = !busy;
    rescan.hidden = !kind.startsWith("bluetooth") || scanning || adapterOff;
    this.#els.status.hidden = !status && rescan.hidden;
    this.#updateButtons();
  }

  #updateButtons() {
    let request = this.#current;
    if (!request || !this.#els) {
      return;
    }
    this.#els.ok.disabled =
      request.kind !== "bluetooth-scan" && !this.#selectedId();
  }
}

const gPanels = new WeakMap();

function panelFor(win, create) {
  let state = gPanels.get(win);
  if (!state && create) {
    state = new DeviceChooserPanel(win);
    gPanels.set(win, state);
  }
  return state;
}

/**
 * Shows the picker for a chooser from `browser`'s engine.
 *
 * @param {Element} browser the <zen-engine-browser>
 * @param {object} chooser see nsIZenEngineDeviceChooserDelegate
 */
export function showDeviceChooser(browser, chooser) {
  panelFor(browser.documentGlobal, true).show(browser, chooser);
}

/** Applies an option or state change (onDeviceChooserUpdate). */
export function updateDeviceChooser(browser, update) {
  panelFor(browser.documentGlobal, false)?.update(browser, update);
}

/** Hides the picker of an engine-dropped chooser (onDeviceChooserClosed). */
export function closeDeviceChooser(browser, requestId) {
  panelFor(browser.documentGlobal, false)?.close(browser, requestId);
}

/** The window's panel and open request, once a chooser was shown (tests). */
export function deviceChooserState(win) {
  let state = gPanels.get(win);
  return state ? { panel: state.panel, current: state.current } : null;
}
