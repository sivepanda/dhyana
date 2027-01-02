// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  BrowserWindowTracker: "resource:///modules/BrowserWindowTracker.sys.mjs",
  setTimeout: "resource://gre/modules/Timer.sys.mjs",
});

const SETTINGS_WINDOW_URL =
  "chrome://browser/content/zen-components/windows/zen-settings-window.xhtml";
const SETTINGS_WINDOW_TYPE = "Zen:Settings";

const FIND_INTERVAL_MS = 50;
const FIND_TRIES = 60;

class nsZenSettings {
  get windowURL() {
    return SETTINGS_WINDOW_URL;
  }

  get windowType() {
    return SETTINGS_WINDOW_TYPE;
  }

  /** @returns {Window|null} The settings window, if one is open. */
  get window() {
    for (const win of Services.wm.getEnumerator(SETTINGS_WINDOW_TYPE)) {
      if (!win.closed) {
        return win;
      }
    }
    return null;
  }

  /**
   * Decides who answers a request to open the settings.
   *
   * @param {string} [paneID] The pane openPreferences() was asked for.
   * @param {object} [extraArgs] The extra arguments of openPreferences().
   * @returns {boolean} Whether the request was handled here.
   */
  handleOpenPreferences(paneID, extraArgs) {
    if (paneID || extraArgs?.urlParams) {
      return false;
    }
    this.open();
    return true;
  }

  /**
   * Opens the settings window, or focuses the one that is already open.
   *
   * @param {string} [pane] The pane to show, e.g. "links".
   * @param {string} [setting] What to point out there: the id of the element
   *   with a setting's name, or its Fluent id.
   * @returns {Window} The settings window.
   */
  open(pane, setting) {
    const existing = this.window;
    if (existing) {
      if (pane) {
        existing.gZenSettingsWindow?.showPane(pane, setting);
      }
      existing.focus();
      return existing;
    }

    const features = "chrome,centerscreen,dialog,resizable=no";
    const args = Cc["@mozilla.org/array;1"].createInstance(Ci.nsIMutableArray);
    for (const value of [pane, setting].filter(Boolean)) {
      const arg = Cc["@mozilla.org/supports-string;1"].createInstance(
        Ci.nsISupportsString
      );
      arg.data = value;
      args.appendElement(arg);
    }
    return Services.ww.openWindow(
      lazy.BrowserWindowTracker.getTopWindow(),
      SETTINGS_WINDOW_URL,
      "_blank",
      features,
      args
    );
  }

  /**
   * Opens what the search of the settings found.
   *
   * @param {ZenSettingEntry} entry From ZenSettingsIndex.
   */
  async openEntry({ place, pane, id, target = id }) {
    if (place == "zen") {
      this.open(pane, target);
      return;
    }
    const content = await this.#openFirefoxPane(pane);
    if (!content || !id) {
      return;
    }
    // The page fills in its panes after it has loaded.
    const find = () =>
      [...content.document.querySelectorAll(`[data-l10n-id="${id}"]`)].find(
        element =>
          element.closest("setting-pane")?.name == pane &&
          element.checkVisibility()
      );
    for (let tries = 0; tries < FIND_TRIES && !find(); tries++) {
      await new Promise(resolve => lazy.setTimeout(resolve, FIND_INTERVAL_MS));
      if (content.closed || content.gLastCategory?.category != pane) {
        return;
      }
    }
    const setting = find();
    if (!setting) {
      return;
    }
    for (const element of content.document.querySelectorAll(".spotlight")) {
      element.classList.remove("spotlight");
    }
    const control =
      setting.closest("setting-control") ?? setting.closest("setting-group");
    control.scrollIntoView({ block: "center" });
    control.classList.add("spotlight");
  }

  /**
   * Opens the Firefox settings page with a search already running in it.
   *
   * @param {string} query What to search for.
   */
  async searchFirefoxSettings(query) {
    const content = await this.#openFirefoxPane("paneGeneral");
    if (!content) {
      return;
    }
    const { gSearchResultsPane } = content;
    gSearchResultsPane.searchInput.value = query;
    await gSearchResultsPane.searchFunction({
      target: gSearchResultsPane.searchInput,
    });
  }

  /**
   * @param {string} pane The pane, as openPreferences() knows it.
   * @returns {Promise<Window|null>} The page, once it can be used.
   */
  async #openFirefoxPane(pane) {
    const win = lazy.BrowserWindowTracker.getTopWindow();
    if (!win) {
      return null;
    }
    await win.openPreferences(pane);
    win.focus();
    const browser = win.gBrowser.selectedBrowser;
    if (
      browser.contentDocument?.readyState != "complete" ||
      !browser.contentWindow.gSearchResultsPane?.inited
    ) {
      await new Promise(resolve => {
        browser.addEventListener("Initialized", resolve, {
          capture: true,
          once: true,
        });
      });
    }
    return browser.contentWindow;
  }
}

export const ZenSettings = new nsZenSettings();
