/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * What the browser shows for Chrome extensions in Blink tabs: the approval
 * prompt, their buttons in the site panel (where Zen has those of its own
 * extensions; the ones in the toolbar are ZenExtensionsSection's), their
 * popups, and the button in the URL bar that adds the extension of the store
 * page in front. The settings pane is ZenSettingsExtensions.mjs.
 */

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  BrowserWindowTracker: "resource:///modules/BrowserWindowTracker.sys.mjs",
  EXTENSIONS_TOPIC:
    "resource:///modules/zen/enginetabs/ZenEngineExtensions.sys.mjs",
  ZenSettings: "resource:///modules/zen/settings/ZenSettings.sys.mjs",
  displayText: "resource:///modules/zen/enginetabs/ZenEngineExtensions.sys.mjs",
  gZenEngineExtensions:
    "resource:///modules/zen/enginetabs/ZenEngineExtensions.sys.mjs",
});
// Synchronous, so the text is there when something opens.
ChromeUtils.defineLazyGetter(lazy, "l10n", () => new Localization([FTL], true));

const FTL = "browser/zen-engine-tabs.ftl";
const STYLESHEET =
  "resource:///modules/zen/enginetabs/zen-engine-extensions.css";
const DEFAULT_ICON =
  "chrome://browser/skin/zen-icons/selectable/extension-puzzle.svg";
const ICON = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;

const SECTION_ID = "zen-engine-extensions-section";
const POPUP_ID = "zen-engine-extension-popup";
const STORE_BUTTON_ID = "zen-engine-extension-install-button";

// Chromium's limits for popups, CSS px.
const MIN_POPUP = 25;
const MAX_POPUP = [800, 600];
// A popup only opens in answer to a click.
const CLICK_VALID_MS = 5000;
const MAX_WARNINGS = 12;

const text = (id, args) => lazy.l10n.formatValueSync(id, args) ?? id;
// Whole numbers: the host reads others as 0.
const clamp = (n, max) =>
  Math.round(Math.max(MIN_POPUP, Math.min(Number(n) || 0, max)));

class nsZenEngineExtensionsUI {
  #styled = new WeakSet();
  #watched = new WeakSet();
  /** Window -> {panel, browser, id} of the open popup */
  #popups = new WeakMap();
  /** browser -> {id, time} of the last button clicked for it */
  #clicks = new WeakMap();
  #busy = new Set();

  #setUp(win) {
    if (!this.#styled.has(win)) {
      this.#styled.add(win);
      win.MozXULElement.insertFTLIfNeeded(FTL);
      win.windowUtils.loadSheetUsingURIString(
        STYLESHEET,
        win.windowUtils.AUTHOR_SHEET
      );
    }
  }

  // Asking the user
  // ---------------

  /**
   * The approval prompt: a dialog of the browser over the whole window, with
   * Cancel as its default and buttons that ignore clicks at first.
   *
   * @returns {Promise<boolean>}
   */
  async prompt(win, { id, name, permissions, warnings, isUpdate, isFirst }) {
    let list = warnings
      .map(warning => lazy.displayText(warning, 160))
      .filter(Boolean);
    let hidden = list.length - MAX_WARNINGS;
    let title = text(
      isUpdate
        ? "zen-engine-extensions-prompt-title-update"
        : "zen-engine-extensions-prompt-title",
      { name }
    );
    // The dialog shows no title in a window.
    let lines = [title, text("zen-engine-extensions-prompt-id", { id }), ""];
    if (list.length) {
      lines.push(
        text("zen-engine-extensions-prompt-can"),
        ...list.slice(0, MAX_WARNINGS).map(warning => `• ${warning}`)
      );
      if (hidden > 0) {
        lines.push(
          text("zen-engine-extensions-prompt-more", { count: hidden })
        );
      }
    } else {
      lines.push(text("zen-engine-extensions-prompt-nothing"));
    }
    if (permissions.length) {
      let names = permissions.map(p => lazy.displayText(p, 60)).join(", ");
      lines.push(
        "",
        text("zen-engine-extensions-prompt-technical", {
          permissions: lazy.displayText(names, 400),
        })
      );
    }
    if (!isUpdate) {
      lines.push("", text("zen-engine-extensions-prompt-scope"));
    }
    if (isFirst) {
      lines.push("", text("zen-engine-extensions-prompt-updates"));
    }
    let P = Services.prompt;
    let flags =
      P.BUTTON_POS_0 * P.BUTTON_TITLE_IS_STRING +
      P.BUTTON_POS_1 * P.BUTTON_TITLE_CANCEL +
      P.BUTTON_POS_1_DEFAULT +
      P.BUTTON_DELAY_ENABLE;
    win.focus();
    let answer = await P.asyncConfirmEx(
      win.browsingContext,
      P.MODAL_TYPE_WINDOW,
      title,
      lines.join("\n"),
      flags,
      text(
        isUpdate
          ? "zen-engine-extensions-prompt-allow"
          : "zen-engine-extensions-prompt-add"
      ),
      null,
      null,
      null,
      false
    );
    return answer.get("buttonNumClicked") === 0;
  }

  #toast(win, titleId, descriptionId, args = {}) {
    if (!win || win.closed || !win.gZenUIManager) {
      return;
    }
    this.#setUp(win);
    win.gZenUIManager.showToast(titleId, {
      descriptionId,
      timeout: 8000,
      l10nArgs: args,
      ...args,
    });
  }

  /** An update waits for the user. It only says so: no prompt by itself. */
  announceUpdate({ name }) {
    this.#toast(
      lazy.BrowserWindowTracker.getTopWindow({ private: false }),
      "zen-engine-extensions-update-toast",
      "zen-engine-extensions-update-toast-text",
      { name }
    );
  }

  /** Installs with a prompt in `win`, and says how it went in a browser
   * window. Returns whether it is there now. */
  async install(win, id) {
    if (this.#busy.has(id)) {
      return false;
    }
    this.#busy.add(id);
    let browserWin = win.gBrowser
      ? win
      : lazy.BrowserWindowTracker.getTopWindow();
    try {
      this.#toast(
        browserWin,
        "zen-engine-extensions-installing-toast",
        "zen-engine-extensions-installing-toast-text"
      );
      let added = await lazy.gZenEngineExtensions.install(id, win);
      browserWin?.gZenUIManager?.hideToast?.(
        "zen-engine-extensions-installing-toast"
      );
      if (added) {
        this.#toast(
          browserWin,
          "zen-engine-extensions-added-toast",
          "zen-engine-extensions-added-toast-text",
          { name: lazy.gZenEngineExtensions.get(id)?.name ?? id }
        );
      }
      return added;
    } catch (e) {
      if (!e.reason) {
        console.error(e);
      }
      this.#toast(
        browserWin,
        "zen-engine-extensions-failed-toast",
        `zen-engine-extensions-error-${e.reason ?? "unknown"}`
      );
      return false;
    } finally {
      this.#busy.delete(id);
      this.#updateStoreButtons();
    }
  }

  async #approve(win, id) {
    try {
      await lazy.gZenEngineExtensions.approve(id, win);
    } catch (e) {
      this.#toast(
        win,
        "zen-engine-extensions-failed-toast",
        `zen-engine-extensions-error-${e.reason ?? "unknown"}`
      );
    }
  }

  // The button in the URL bar, on store pages
  // -----------------------------------------

  /** For each browser window, while the feature is on. */
  watchWindow(win) {
    if (this.#watched.has(win)) {
      this.#updateStoreButton(win);
      return;
    }
    this.#watched.add(win);
    this.#setUp(win);
    let doc = win.document;
    let button = win.MozXULElement.parseXULToFragment(`
      <hbox id="${STORE_BUTTON_ID}" class="urlbar-page-action" role="button"
            data-l10n-id="zen-engine-extensions-install-button" hidden="true"
            showing="true">
        <image class="urlbar-icon"/>
      </hbox>`).firstElementChild;
    button.addEventListener("click", event => {
      let id = this.#storeItem(win);
      if (event.button === 0 && id) {
        this.install(win, id);
      }
    });
    doc.getElementById("page-action-buttons").before(button);

    let update = () => this.#updateStoreButton(win);
    let listener = { onLocationChange: update };
    win.gBrowser.addProgressListener(listener);
    Services.obs.addObserver(update, lazy.EXTENSIONS_TOPIC);
    win.addEventListener(
      "unload",
      () => {
        Services.obs.removeObserver(update, lazy.EXTENSIONS_TOPIC);
        win.gBrowser?.removeProgressListener(listener);
      },
      { once: true }
    );
    update();
  }

  /** The extension of the store page in front, unless it is there already. */
  #storeItem(win) {
    let { gZenEngineExtensions } = lazy;
    if (!gZenEngineExtensions.enabled) {
      return null;
    }
    let id = gZenEngineExtensions.idFrom(win.gBrowser.currentURI.spec);
    return id && !gZenEngineExtensions.has(id) && !this.#busy.has(id)
      ? id
      : null;
  }

  #updateStoreButton(win) {
    let button = win.document?.getElementById(STORE_BUTTON_ID);
    if (button) {
      button.hidden = !this.#storeItem(win);
    }
  }

  #updateStoreButtons() {
    for (let win of Services.wm.getEnumerator("navigator:browser")) {
      this.#updateStoreButton(win);
    }
  }

  // Buttons in the site panel
  // -------------------------

  /** ZenSiteDataPanel, each time the panel opens. */
  updatePanel(win) {
    let doc = win.document;
    let section = doc.getElementById(SECTION_ID);
    let browser = win.gBrowser.selectedBrowser;
    let shown =
      lazy.gZenEngineExtensions.enabled && browser.zenEngine === "blink";
    if (!shown) {
      if (section) {
        section.hidden = true;
      }
      return;
    }
    section ??= this.#createSection(win);
    section.hidden = false;
    let buttons = lazy.gZenEngineExtensions
      .buttonsFor(browser)
      .map(item => this.#createButton(win, browser, item));
    let list = section.querySelector(".zen-engine-extensions-list");
    list.replaceChildren(...buttons);
    list.hidden = !buttons.length;
    section.querySelector(".zen-engine-extensions-none").hidden =
      !!buttons.length;
  }

  #createSection(win) {
    this.#setUp(win);
    let section = win.MozXULElement.parseXULToFragment(`
      <vbox id="${SECTION_ID}" class="zen-site-data-section">
        <hbox class="zen-site-data-section-header">
          <label data-l10n-id="zen-engine-extensions-panel-header" flex="1"/>
          <label class="zen-engine-extensions-manage"
                 data-l10n-id="zen-generic-manage"/>
        </hbox>
        <hbox class="zen-engine-extensions-list"/>
        <description class="zen-engine-extensions-none"
                     data-l10n-id="zen-engine-extensions-panel-none"/>
      </vbox>`).firstElementChild;
    section
      .querySelector(".zen-engine-extensions-manage")
      .addEventListener("click", () => {
        win.gZenSiteDataPanel.unifiedPanel.hidePopup();
        this.openSettings();
      });
    win.document.getElementById("zen-site-data-section-addons").after(section);
    return section;
  }

  openSettings() {
    lazy.ZenSettings.open("engine-extensions");
  }

  /**
   * How a button of gZenEngineExtensions.buttonsFor() looks, wherever it is.
   * Everything the extension chose is checked here.
   */
  describeButton({ name, icon, action, needsApproval }) {
    let shown = action?.icon || icon;
    let isOwn = ICON.test(shown);
    let badge = needsApproval ? "!" : lazy.displayText(action?.badge, 5);
    let colors = null;
    let argb = needsApproval ? 0 : Number(action?.badgeColor) >>> 0;
    if (badge && argb >>> 24) {
      let [r, g, b] = [16, 8, 0].map(shift => (argb >>> shift) & 255);
      colors = {
        background: `rgb(${r}, ${g}, ${b})`,
        text: r * 0.299 + g * 0.587 + b * 0.114 > 150 ? "black" : "white",
      };
    }
    return {
      title: needsApproval
        ? text("zen-engine-extensions-button-review", { name })
        : lazy.displayText(action?.title) || name,
      icon: isOwn ? shown : DEFAULT_ICON,
      isDefaultIcon: !isOwn,
      badge,
      colors,
      disabled: !needsApproval && !action?.enabled,
    };
  }

  /** What a click on a button does. A popup opens at `anchor`. */
  run(win, browser, { id, needsApproval }, anchor = null) {
    if (needsApproval) {
      this.#approve(win, id);
    } else {
      this.click(browser, id, anchor);
    }
  }

  #createButton(win, browser, item) {
    let look = this.describeButton(item);
    let html = tag =>
      win.document.createElementNS("http://www.w3.org/1999/xhtml", tag);
    let button = win.document.createXULElement("toolbarbutton");
    button.className = "zen-engine-extension-button";
    button.dataset.extensionId = item.id;
    button.setAttribute("tooltiptext", look.title);
    button.setAttribute("aria-label", look.title);

    let image = html("img");
    image.alt = "";
    image.src = look.icon;
    image.classList.toggle("default-icon", look.isDefaultIcon);
    button.append(image);

    if (look.badge) {
      let label = html("span");
      label.className = "zen-engine-extension-badge";
      label.textContent = look.badge;
      if (look.colors) {
        label.style.backgroundColor = look.colors.background;
        label.style.color = look.colors.text;
      }
      button.append(label);
    }
    button.disabled = look.disabled;
    button.addEventListener("command", () => {
      win.gZenSiteDataPanel.unifiedPanel.hidePopup();
      this.run(win, browser, item);
    });
    return button;
  }

  /** The state of a tab's buttons changed. */
  buttonsChanged(browser) {
    let win = browser.documentGlobal;
    win?.gZenExtensionsSection?.buttonsChanged(browser);
    if (
      win?.gBrowser?.selectedBrowser === browser &&
      win.gZenSiteDataPanel?.unifiedPanel.state === "open"
    ) {
      this.updatePanel(win);
    }
  }

  click(browser, id, anchor = null) {
    this.#clicks.set(browser, { id, anchor, time: ChromeUtils.now() });
    browser.sendUIMessage("extensionClick", { id });
  }

  // Popups
  // ------

  /** The host's answer to a click. */
  clicked(browser, message) {
    let click = this.#clicks.get(browser);
    this.#clicks.delete(browser);
    let win = browser.documentGlobal;
    if (
      !message.popup ||
      click?.id !== message.id ||
      ChromeUtils.now() - click.time > CLICK_VALID_MS ||
      win.gBrowser.selectedBrowser !== browser
    ) {
      return;
    }
    let uri = Services.io.newURI(message.popup);
    if (
      message.popup.startsWith(`chrome-extension://${message.id}/`) &&
      lazy.gZenEngineExtensions.canLoad(uri)
    ) {
      this.#openPopup(win, browser, message.id, uri, {
        isPrivate: !!message.private,
        anchor: click.anchor,
      });
    }
  }

  #openPopup(win, tabBrowser, id, uri, { isPrivate, anchor }) {
    this.closePopup(win);
    this.#setUp(win);
    let doc = win.document;
    let name = lazy.gZenEngineExtensions.get(id).name;

    let panel = doc.createXULElement("panel");
    panel.id = POPUP_ID;
    panel.setAttribute("type", "arrow");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", name);
    // Whose it is: the page itself could claim to be anyone.
    let header = doc.createXULElement("label");
    header.className = "zen-engine-extension-popup-name";
    header.setAttribute("value", name);
    header.setAttribute("crop", "end");

    let browser = doc.createXULElement("zen-engine-browser");
    browser.setAttribute("engine", "blink");
    if (tabBrowser.userContextId) {
      browser.setAttribute("usercontextid", tabBrowser.userContextId);
    }
    let close = () => this.closePopup(win);
    browser.extensionPopup = {
      id,
      isPrivate,
      onClose: close,
      onNewWindow: ({ url, disposition }) => {
        if (
          /^https?:/.test(url) ||
          url.startsWith(`chrome-extension://${id}/`)
        ) {
          lazy.gZenEngineExtensions.openPage(win, url, {
            userContextId: tabBrowser.userContextId,
            inBackground: /background/i.test(disposition || ""),
          });
          close();
        }
      },
    };
    let box = doc.createXULElement("vbox");
    box.append(header, browser);
    panel.append(box);
    this.#popups.set(win, { panel, browser, id });

    panel.addEventListener(
      "keydown",
      event => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          close();
        }
      },
      true
    );
    let onTabSelect = close;
    win.gBrowser.tabContainer.addEventListener("TabSelect", onTabSelect);
    panel.addEventListener("popupshown", event => {
      if (event.target !== panel) {
        return;
      }
      browser.docShellIsActive = true;
      browser.loadURI(uri);
      let [maxWidth, maxHeight] = this.#maxSize(win);
      if (!browser.sendUIMessage("extensionPopup", { maxWidth, maxHeight })) {
        close();
        return;
      }
      browser.focus();
    });
    panel.addEventListener("popuphidden", event => {
      if (event.target !== panel) {
        return;
      }
      win.gBrowser?.tabContainer.removeEventListener("TabSelect", onTabSelect);
      if (this.#popups.get(win)?.panel === panel) {
        this.#popups.delete(win);
      }
      browser.destroy();
      panel.remove();
    });
    doc.getElementById("mainPopupSet").append(panel);
    // The button that was clicked, unless it is gone by now.
    if (!anchor?.isConnected || !anchor.getBoundingClientRect().width) {
      anchor = win.gZenSiteDataPanel.anchor;
    }
    anchor.setAttribute("open", "true");
    panel.addEventListener("popuphidden", event => {
      if (event.target === panel) {
        anchor.removeAttribute("open");
      }
    });
    panel.openPopup(anchor, "bottomright topright");
  }

  #maxSize(win) {
    let { availWidth, availHeight } = win.screen;
    return [
      clamp(availWidth * 0.8, MAX_POPUP[0]),
      clamp(availHeight * 0.7, MAX_POPUP[1]),
    ];
  }

  popupSize(browser, { width, height }) {
    if (!browser.extensionPopup) {
      return;
    }
    let max = this.#maxSize(browser.documentGlobal);
    browser.style.width = `${clamp(width, max[0])}px`;
    browser.style.height = `${clamp(height, max[1])}px`;
  }

  closePopup(win) {
    this.#popups.get(win)?.panel.hidePopup();
  }

  /** For tests: the open popup's browser. */
  popupBrowser(win) {
    return this.#popups.get(win)?.browser ?? null;
  }
}

export const gZenEngineExtensionsUI = new nsZenEngineExtensionsUI();
