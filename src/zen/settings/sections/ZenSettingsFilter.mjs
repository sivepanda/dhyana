/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  AppConstants: "resource://gre/modules/AppConstants.sys.mjs",
  ZenSettings: "resource:///modules/zen/settings/ZenSettings.sys.mjs",
  ZenSettingsIndex: "resource:///modules/zen/settings/ZenSettingsIndex.sys.mjs",
});

const kUnfilteredPanes = new Set(["shortcuts"]);
const kMissAttribute = "data-filter-miss";
// The button below them searches for the rest.
const kMaxFirefoxSettings = 10;

export class ZenSettingsFilter {
  #input = document.getElementById("zen-settings-filter");
  #moreButton = document.getElementById("zen-settings-filter-more");
  #empty = document.getElementById("zen-settings-filter-empty");
  #firefox = document.getElementById("zen-settings-filter-firefox");
  #searchId = 0;

  constructor(settings) {
    this.settings = settings;
    this.#input.addEventListener("input", () => this.#onInput());
    this.#input.addEventListener("keydown", event => {
      if (event.key == "Escape" && this.#input.value) {
        event.preventDefault();
        this.#input.value = "";
        this.#onInput();
      }
    });
    this.#moreButton.addEventListener("click", () => {
      lazy.ZenSettings.searchFirefoxSettings(this.#input.value.trim());
      window.close();
    });
    window.addEventListener("keydown", event => {
      const accel =
        lazy.AppConstants.platform == "macosx" ? event.metaKey : event.ctrlKey;
      if (accel && !event.altKey && event.key.toLowerCase() == "f") {
        event.preventDefault();
        this.focus();
      }
    });
  }

  focus() {
    this.#input.focus();
    this.#input.select();
  }

  get isActive() {
    return document.documentElement.hasAttribute("data-filtering");
  }

  get #words() {
    return this.#input.value.toLowerCase().split(/\s+/).filter(Boolean);
  }

  clear() {
    this.#input.value = "";
    document.documentElement.removeAttribute("data-filtering");
    for (const element of document.querySelectorAll(`[${kMissAttribute}]`)) {
      element.removeAttribute(kMissAttribute);
    }
    this.#searchId++;
    this.#empty.hidden = true;
    this.#firefox.hidden = true;
    this.#moreButton.hidden = true;
  }

  #onInput() {
    const words = this.#words;
    if (!words.length) {
      if (this.isActive) {
        this.settings.showPane(this.settings.currentPane);
      }
      return;
    }
    if (!this.isActive) {
      document.documentElement.setAttribute("data-filtering", "");
      this.#moreButton.hidden = false;
      for (const section of Object.values(this.settings.sections)) {
        for (const pane of this.#panes) {
          section.onPaneShown?.(pane.dataset.pane);
        }
      }
      document.l10n.setAttributes(
        document.getElementById("zen-settings-title"),
        "zen-settings-window-filter-results"
      );
    }
    this.#filter(words);
  }

  get #panes() {
    return [...document.querySelectorAll(".zen-settings-pane")].filter(
      pane => !kUnfilteredPanes.has(pane.dataset.pane)
    );
  }

  #filter(words) {
    let anyMatch = false;
    for (const category of document.querySelectorAll(
      ".zen-settings-category[data-pane]"
    )) {
      // eslint-disable-next-line no-shadow
      const name = category.dataset.pane;
      const pane = document.getElementById(`zen-settings-pane-${name}`);
      const label = category.textContent.trim();
      const labelMatches = matches(label.toLowerCase(), words);
      let paneMatches = false;
      if (category.hidden || kUnfilteredPanes.has(name)) {
        pane.hidden = true;
      } else {
        pane.dataset.filterTitle = label;
        paneMatches = this.#filterPane(pane, labelMatches ? [] : words);
        pane.hidden = !paneMatches;
      }
      category.toggleAttribute(kMissAttribute, !paneMatches && !labelMatches);
      anyMatch ||= paneMatches;
    }
    document.getElementById("zen-settings-panes").scrollTop = 0;
    this.#filterFirefoxSettings(anyMatch);
  }

  /** Lists the settings of about:preferences below Zen's own. */
  async #filterFirefoxSettings(anyMatch) {
    const searchId = ++this.#searchId;
    if (anyMatch) {
      this.#empty.hidden = true;
    }
    let entries = [];
    try {
      entries = await lazy.ZenSettingsIndex.search(
        this.#input.value,
        "firefox"
      );
    } catch (ex) {
      console.error("Failed to search the Firefox settings", ex);
    }
    if (searchId != this.#searchId) {
      return;
    }
    document
      .getElementById("zen-settings-filter-firefox-list")
      .replaceChildren(
        ...entries
          .slice(0, kMaxFirefoxSettings)
          .map(entry => this.#createFirefoxRow(entry))
      );
    this.#firefox.hidden = !entries.length;
    this.#empty.hidden = anyMatch || !!entries.length;
  }

  #createFirefoxRow(entry) {
    const row = document.createElement("button");
    row.className = "zen-settings-row zen-settings-link-row";
    row.dataset.pane = entry.pane;
    row.toggleAttribute("data-opens-preferences", true);
    const text = document.createElement("span");
    text.className = "zen-settings-row-text";
    const label = document.createElement("span");
    label.textContent = entry.label;
    text.append(label);
    if (entry.id) {
      row.dataset.setting = entry.id;
      const pane = document.createElement("span");
      pane.className = "zen-settings-row-description";
      pane.textContent = entry.paneLabel;
      text.append(pane);
    }
    row.append(text);
    row.addEventListener("click", () => {
      lazy.ZenSettings.openEntry(entry);
      window.close();
    });
    return row;
  }

  #filterPane(pane, words) {
    const groups = new Set(pane.querySelectorAll(".zen-settings-group"));
    let paneMatches = false;
    for (const group of groups) {
      const groupMatches =
        !isHiddenWithin(group, pane) && this.#filterGroup(group, words);
      group.toggleAttribute(kMissAttribute, !groupMatches);
      paneMatches ||= groupMatches;
    }
    for (const child of pane.children) {
      if (!groups.has(child) && !child.querySelector(".zen-settings-group")) {
        child.toggleAttribute(kMissAttribute, !!words.length);
      }
    }
    return paneMatches;
  }

  #filterGroup(group, words) {
    const rows = [...group.querySelectorAll(".zen-settings-row")];
    const heading = group.querySelector("h2");
    const showAll =
      !rows.length || (heading && matches(textOf(heading), words));
    let groupMatches = showAll && matches(textOf(group), words);
    for (const row of rows) {
      const rowMatches =
        !isHiddenWithin(row, group) && (showAll || matches(textOf(row), words));
      row.toggleAttribute(kMissAttribute, !rowMatches);
      groupMatches ||= rowMatches;
    }
    return groupMatches;
  }
}

function matches(text, words) {
  return words.every(word => text.includes(word));
}

function textOf(element) {
  const labels = [...element.querySelectorAll("[label]")].map(labelled =>
    labelled.getAttribute("label")
  );
  return [element.textContent, ...labels].join(" ").toLowerCase();
}

function isHiddenWithin(element, ancestor) {
  for (let node = element; node && node != ancestor; node = node.parentNode) {
    if (node.hidden) {
      return true;
    }
  }
  return false;
}
