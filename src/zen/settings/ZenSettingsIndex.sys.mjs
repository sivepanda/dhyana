/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  FIREFOX_L10N_FILES,
  FIREFOX_PANES,
} from "resource:///modules/zen/settings/ZenFirefoxSettings.sys.mjs";

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  LaunchOnLogin: "resource://gre/modules/LaunchOnLogin.sys.mjs",
  UIState: "resource://services-sync/UIState.sys.mjs",
  ZenBuildUpdates: "resource:///modules/zen/updates/ZenBuildUpdates.sys.mjs",
  ZenSettings: "resource:///modules/zen/settings/ZenSettings.sys.mjs",
  gZenEngineManager:
    "resource:///modules/zen/enginetabs/ZenEngineManager.sys.mjs",
});

const isSignedOut = () =>
  lazy.UIState.get().status == lazy.UIState.STATUS_NOT_CONFIGURED;

/**
 * When the parts of the settings window that come and go are there, by their
 * id or, for a pane, its name. Any other part is there unless it's hidden in
 * the markup.
 */
const CONDITIONS = {
  containers: () =>
    Services.prefs.getBoolPref("privacy.userContext.enabled", false),
  "engine-extensions": () => !!lazy.gZenEngineManager.getBackend("blink"),
  "zen-settings-builds": () => lazy.ZenBuildUpdates.isAvailable,
  "zen-settings-hardware-acceleration": () =>
    !Services.prefs.getBoolPref(
      "browser.preferences.defaultPerformanceSettings.enabled",
      true
    ),
  "zen-settings-launch-on-login": () =>
    lazy.LaunchOnLogin.isSupported() &&
    Services.prefs.getBoolPref(
      "browser.startup.windowsLaunchOnLogin.enabled",
      false
    ),
  "zen-settings-sync": () =>
    Services.prefs.getBoolPref("identity.fxaccounts.enabled", true),
  "zen-settings-sync-account": () => !isSignedOut(),
  "zen-settings-sync-signed-out": isSignedOut,
  // It moves into the list of shortcuts when that is shown.
  "zen-settings-vim-find": () => true,
};

const LABELLED = "[data-l10n-id], [data-label-from]";

/**
 * @typedef {object} ZenSettingEntry
 * @property {"zen"|"firefox"} place Zen's window, or about:preferences.
 * @property {string} pane The pane, as the place names it.
 * @property {string} paneLabel What the user calls it.
 * @property {string|null} id The Fluent id of the setting's name. Null for a
 *   pane itself.
 * @property {string} [target] What finds it on its pane, if not the Fluent id:
 *   the id of the element with its name, as the text of some can change.
 * @property {string} icon The pane's icon.
 * @property {string} label The name of the setting, or of the pane.
 */

/** Finds settings by name, in Zen's window and in Firefox's page. */
class nsZenSettingsIndex {
  #entries = null;
  #locales = null;

  /**
   * @param {string} query What the user typed.
   * @param {"zen"|"firefox"} [place] Only the settings of one place.
   * @returns {Promise<ZenSettingEntry[]>} The best matches first.
   */
  async search(query, place) {
    const text = fold(query);
    // Not the "&" of "Privacy & Security", which some names spell out.
    const words = text.split(/\s+/).filter(word => /[\p{L}\p{N}]/u.test(word));
    if (!words.length) {
      return [];
    }
    const matches = [];
    for (const entry of await this.#available()) {
      const score =
        (!place || entry.place == place) && scoreOf(entry, text, words);
      if (score) {
        matches.push({ entry, score });
      }
    }
    matches.sort((a, b) => b.score - a.score);
    return matches.map(({ entry }) => entry);
  }

  /** @returns {Promise<ZenSettingEntry[]>} The panes of both places. */
  async getPanes() {
    return (await this.#available()).filter(entry => !entry.id);
  }

  async #available() {
    const locales = Services.locale.appLocalesAsBCP47.join();
    if (!this.#entries || this.#locales != locales) {
      this.#locales = locales;
      this.#entries = this.#load();
      this.#entries.catch(() => (this.#entries = null));
    }
    return (await this.#entries).filter(entry =>
      entry.conditions.every(name => CONDITIONS[name]())
    );
  }

  async #load() {
    const [zen, firefox] = await Promise.all([
      this.#loadZenSettings(),
      this.#loadFirefoxSettings(),
    ]);
    return [...zen, ...firefox];
  }

  /** Reads the window's own markup, so it can't miss a setting. */
  async #loadZenSettings() {
    const response = await fetch(lazy.ZenSettings.windowURL);
    const parser = new DOMParser();
    parser.forceEnableXULXBL();
    const doc = parser.parseFromString(
      await response.text(),
      "application/xhtml+xml"
    );
    const panes = [];
    const settings = new Map();
    for (const category of doc.querySelectorAll(
      ".zen-settings-category[data-pane]"
    )) {
      const { pane } = category.dataset;
      const conditions = conditionsOf(category, pane);
      const section = doc.getElementById(`zen-settings-pane-${pane}`);
      if (!conditions || !section) {
        continue;
      }
      const common = {
        place: "zen",
        pane,
        paneId: idOf(category.querySelector(LABELLED)),
        icon: category.querySelector("img").getAttribute("src"),
      };
      panes.push({ ...common, id: null, textIds: [], conditions });
      for (const setting of settingsIn(section)) {
        // What is on two panes is found on the last one, its own.
        settings.set(setting.id, {
          ...common,
          ...setting,
          conditions: [...conditions, ...setting.conditions],
        });
      }
    }
    const files = [...doc.querySelectorAll('link[rel="localization"]')].map(
      link => link.getAttribute("href")
    );
    return localize([...panes, ...settings.values()], files);
  }

  async #loadFirefoxSettings() {
    const panes = [];
    const settings = [];
    for (const { pane, l10nId, icon, ids } of FIREFOX_PANES) {
      const common = {
        place: "firefox",
        pane,
        paneId: l10nId,
        icon,
        textIds: [],
        conditions: [],
      };
      panes.push({ ...common, id: null });
      settings.push(...ids.map(id => ({ ...common, id })));
    }
    return localize([...panes, ...settings], FIREFOX_L10N_FILES);
  }
}

function idOf(element) {
  return element?.dataset.l10nId ?? element?.dataset.labelFrom ?? null;
}

/**
 * @param {Element} element
 * @param {string} [pane] The pane's name, if the element stands for a pane.
 * @returns {string[]|null} The names of the conditions under which it's
 *   there, or null if it never is.
 */
function conditionsOf(element, pane) {
  const conditions = [];
  for (
    let node = element;
    node && !node.classList.contains("zen-settings-pane");
    node = node.parentElement
  ) {
    const name =
      pane ||
      node.id ||
      (node == element && node.querySelector("moz-toggle[id]")?.id);
    if (name in CONDITIONS) {
      conditions.push(name);
    } else if (node.hasAttribute("hidden")) {
      return null;
    }
    if (pane) {
      break;
    }
  }
  return conditions;
}

/** The rows of a pane, and the headings of groups that fill in later. */
function* settingsIn(section) {
  for (const row of section.querySelectorAll(".zen-settings-row")) {
    const text = row.querySelector(".zen-settings-row-text");
    const label = text?.matches(LABELLED)
      ? text
      : text?.querySelector(":scope > :first-child:is([data-l10n-id])");
    yield* settingFrom(label, row);
  }
  for (const group of section.querySelectorAll(".zen-settings-group")) {
    if (!group.querySelector(".zen-settings-row > .zen-settings-row-text")) {
      yield* settingFrom(group.querySelector("h2"), group);
    }
  }
}

function* settingFrom(label, element) {
  const id = idOf(label);
  const conditions = id && conditionsOf(element);
  if (!conditions) {
    return;
  }
  const heading = element.closest(".zen-settings-group")?.querySelector("h2");
  const textIds = [heading, ...element.querySelectorAll(LABELLED)]
    .map(idOf)
    .filter(textId => textId && textId != id);
  yield { id, target: label.id || id, textIds, conditions };
}

/** Gives the entries their names, and the text they are found by. */
async function localize(entries, files) {
  const ids = [
    ...new Set(
      entries.flatMap(({ id, paneId, textIds }) =>
        [id, paneId, ...textIds].filter(Boolean)
      )
    ),
  ];
  const keys = ids.map(id => ({ id }));
  const load = async (...args) => {
    const messages = await new Localization(files, ...args).formatMessages(
      keys
    );
    return new Map(ids.map((id, index) => [id, messages[index]]));
  };
  const own = await load();
  // The English words find a setting in every language.
  const english = Services.locale.appLocaleAsBCP47.startsWith("en")
    ? own
    : await load(false, undefined, ["en-US"]);

  return entries
    .map(({ paneId, textIds, ...entry }) => {
      const nameId = entry.id ?? paneId;
      const all = [nameId, ...(entry.id ? [paneId] : []), ...textIds];
      return {
        ...entry,
        label: nameOf(own.get(nameId)),
        paneLabel: nameOf(own.get(paneId)),
        names: [own, english].map(messages =>
          fold(nameOf(messages.get(nameId)))
        ),
        text: fold(
          [own, english]
            .flatMap(messages => all.map(id => textOf(messages.get(id))))
            .join(" ")
        ),
      };
    })
    .filter(entry => entry.label);
}

const stripTags = text => text.replace(/<[^>]*>/g, "").trim();

function nameOf(message) {
  const attribute = ["label", "heading", "title"]
    .map(name => message?.attributes?.find(attr => attr.name == name)?.value)
    .find(Boolean);
  return stripTags(message?.value ?? attribute ?? "");
}

function textOf(message) {
  const attributes = (message?.attributes ?? [])
    .filter(({ name }) => !["accesskey", "style"].includes(name))
    .map(({ value }) => value);
  return stripTags([message?.value, ...attributes].filter(Boolean).join(" "));
}

/** Without case and accents. */
function fold(text) {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
}

function scoreOf({ names, text }, query, words) {
  if (!words.every(word => text.includes(word))) {
    return 0;
  }
  return Math.max(...names.map(name => scoreOfName(name, query, words)));
}

function scoreOfName(name, query, words) {
  if (name == query) {
    return 5;
  }
  if (name.startsWith(query)) {
    return 4;
  }
  const own = name.split(/[^\p{L}\p{N}]+/u);
  if (words.every(word => own.some(part => part.startsWith(word)))) {
    return 3;
  }
  return words.every(word => name.includes(word)) ? 2 : 1;
}

export const ZenSettingsIndex = new nsZenSettingsIndex();
