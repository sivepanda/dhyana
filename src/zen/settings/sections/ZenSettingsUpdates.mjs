/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  AppConstants: "resource://gre/modules/AppConstants.sys.mjs",
  ZenBuildUpdates: "resource:///modules/zen/updates/ZenBuildUpdates.sys.mjs",
});

const kLocationPref = "zen.updates.builds.location";
const kStrings = "zen-build-update-settings";
// A folder that can't be updated at all. Other problems can pass.
const kUnsupportedReasons = new Set([
  "bad-program",
  "development-build",
  "mount-point",
  "root",
  "system-package",
  "unwritable",
]);

/** New builds of Dhyana: where they are, getting one and going back. */
export class ZenSettingsUpdates {
  #reason = null;
  #l10n = new Localization([
    "branding/brand.ftl",
    "browser/zen-build-updates.ftl",
  ]);

  constructor(settings) {
    if (!lazy.ZenBuildUpdates.isAvailable) {
      return;
    }
    this.#get("builds").hidden = false;
    document.l10n.setAttributes(
      this.#get("builds-version"),
      `${kStrings}-version`,
      {
        version: lazy.AppConstants.MOZ_APP_VERSION_DISPLAY,
        date: lazy.ZenBuildUpdates.formatBuildDate(Services.appinfo.appBuildID),
      }
    );
    const input = this.#get("builds-location");
    input.addEventListener("change", () => {
      lazy.ZenBuildUpdates.location = input.value;
      this.#check();
    });
    settings.watchPrefs([kLocationPref], () => {
      input.value = lazy.ZenBuildUpdates.location;
      input.disabled = Services.prefs.prefIsLocked(kLocationPref);
      lazy.ZenBuildUpdates.locationChanged();
    });
    settings.watchTopics([lazy.ZenBuildUpdates.CHANGED_TOPIC], () =>
      this.#render()
    );
    this.#render();
    /** Resolves once the earlier versions are listed. */
    this.promiseVersions = this.#listVersions();
  }

  get actions() {
    return {
      "check-for-builds": () => this.#check(),
      "install-build": () => lazy.ZenBuildUpdates.install(),
      "cancel-build": () => lazy.ZenBuildUpdates.cancel(),
    };
  }

  #get(part) {
    return document.getElementById(`zen-settings-${part}`);
  }

  #check() {
    if (!this.#reason) {
      lazy.ZenBuildUpdates.check();
    }
  }

  /** The Fluent id and arguments of the line below the version. */
  get #stateText() {
    const updates = lazy.ZenBuildUpdates;
    switch (updates.phase) {
      case "checking":
        return [`${kStrings}-checking`];
      case "newest":
        return [`${kStrings}-newest`];
      case "preparing":
        return updates.progress === null
          ? ["zen-build-update-preparing-heading"]
          : [
              "zen-build-update-downloading-heading",
              { percent: updates.progress },
            ];
      case "restarting":
        return ["zen-build-update-restarting-heading"];
    }
    if (this.#reason) {
      return [updates.errorTextId(this.#reason)];
    }
    return updates.error ? [updates.errorL10nId] : [];
  }

  #render() {
    const updates = lazy.ZenBuildUpdates;
    const state = this.#get("builds-state");
    const [id, args] = this.#stateText;
    state.hidden = !id;
    if (id) {
      document.l10n.setAttributes(state, id, args);
    }
    this.#get("builds-check").disabled =
      updates.isBusy || !updates.location || !!this.#reason;
    this.#get("builds-location-row").inert =
      updates.phase == "preparing" || updates.phase == "restarting";

    const { build } = updates;
    this.#get("builds-available").hidden = !build || !!this.#reason;
    if (build) {
      document.l10n.setAttributes(
        this.#get("builds-available-date"),
        `${kStrings}-available`,
        { date: updates.formatBuildDate(build.id) }
      );
      this.#get("builds-notes").textContent = build.notes.join("\n");
    }
    const isPreparing = updates.phase == "preparing";
    this.#get("builds-install").hidden = isPreparing;
    this.#get("builds-install").disabled = updates.isBusy;
    this.#get("builds-cancel").hidden = !isPreparing;
    for (const button of this.#get("previous-builds").querySelectorAll(
      "button"
    )) {
      button.disabled = updates.isBusy;
    }
  }

  async #listVersions() {
    const { reason, versions } = await lazy.ZenBuildUpdates.status();
    if (window.closed) {
      return;
    }
    this.#reason = kUnsupportedReasons.has(reason) ? reason : null;
    const group = this.#get("previous-builds");
    group.hidden = !versions.length;
    group
      .querySelector(".zen-settings-card")
      .replaceChildren(...versions.map(version => this.#createRow(version)));
    this.#render();
  }

  #createRow(version) {
    const row = document.createElement("div");
    row.className = "zen-settings-row";
    row.dataset.version = version.name;
    const text = document.createElement("span");
    text.className = "zen-settings-row-text";
    const title = document.createElement("span");
    document.l10n.setAttributes(title, `${kStrings}-previous`, {
      version: version.version,
      date: lazy.ZenBuildUpdates.formatBuildDate(version.build),
    });
    const until = document.createElement("span");
    until.className = "zen-settings-row-description";
    document.l10n.setAttributes(
      until,
      `${kStrings}-previous-until${version.hasProfile ? "-saved" : ""}`,
      { date: lazy.ZenBuildUpdates.formatDate(version.until) }
    );
    text.append(title, until);
    const button = document.createElement("button");
    button.className = "zen-settings-button";
    document.l10n.setAttributes(button, `${kStrings}-back`);
    button.addEventListener("click", () => this.#goBack(version));
    row.append(text, button);
    return row;
  }

  async #goBack(version) {
    const { hasProfile } = version;
    const kBack = "zen-build-update-back";
    const [title, body, restore, keep, go, cancel] =
      await this.#l10n.formatValues([
        `${kBack}-title`,
        {
          id: `${kBack}-${hasProfile ? "saved" : "unsaved"}`,
          args: { date: lazy.ZenBuildUpdates.formatDate(version.until) },
        },
        `${kBack}-restore`,
        `${kBack}-keep`,
        `${kBack}-go`,
        `${kBack}-cancel`,
      ]);
    const prompts = Services.prompt;
    // Closing the question answers 1.
    const flags =
      prompts.BUTTON_POS_0 * prompts.BUTTON_TITLE_IS_STRING +
      prompts.BUTTON_POS_1 * prompts.BUTTON_TITLE_IS_STRING +
      (hasProfile ? prompts.BUTTON_POS_2 * prompts.BUTTON_TITLE_IS_STRING : 0) +
      prompts.BUTTON_POS_1_DEFAULT;
    const answer = prompts.confirmEx(
      window,
      title,
      body,
      flags,
      hasProfile ? restore : go,
      cancel,
      hasProfile ? keep : null,
      null,
      {}
    );
    if (answer != 1) {
      lazy.ZenBuildUpdates.rollback(version.name, hasProfile && answer == 0);
    }
  }
}
