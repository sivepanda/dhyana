/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const kRecommendedPerformancePref =
  "browser.preferences.defaultPerformanceSettings.enabled";
const kHardwareAccelerationPref = "layers.acceleration.disabled";

const kAllowPref = "zen.engines.blink.allow-without";
const kAllowAllPref = "zen.engines.blink.allow-unblocked-trackers";
// What each row takes back: names in kAllowPref.
const kAllowedRows = {
  trackers: ["trackers", "trackers-off"],
  "private-trackers": ["private-trackers", "private-trackers-off"],
  "private-fingerprinting": ["private-fingerprinting"],
};

export class ZenSettingsAdvanced {
  constructor(settings) {
    this.settings = settings;
    this.#initPerformance();
    this.settings.watchPrefs([kAllowPref, kAllowAllPref], () =>
      this.#updateChromiumAllowed()
    );
  }

  /** Where the user let Chromium tabs do without one of Firefox's protections. */
  #updateChromiumAllowed() {
    const allowed = Services.prefs
      .getStringPref(kAllowPref, "")
      .split(",")
      .map(name => name.trim());
    const rows = Object.entries(kAllowedRows)
      .filter(([, names]) => names.some(name => allowed.includes(name)))
      .map(([id, names]) =>
        this.#createAllowedRow(id, () =>
          Services.prefs.setStringPref(
            kAllowPref,
            allowed.filter(name => name && !names.includes(name)).join(",")
          )
        )
      );
    if (Services.prefs.getBoolPref(kAllowAllPref, false)) {
      rows.push(
        this.#createAllowedRow("all", () =>
          Services.prefs.clearUserPref(kAllowAllPref)
        )
      );
    }
    const group = document.getElementById("zen-settings-chromium-allowed");
    group.hidden = !rows.length;
    group.querySelector(".zen-settings-card").replaceChildren(...rows);
  }

  #createAllowedRow(id, undo) {
    const kStrings = "zen-settings-window-chromium-allowed";
    const row = document.createElement("div");
    row.className = "zen-settings-row";
    row.dataset.allowed = id;
    const text = document.createElement("span");
    text.className = "zen-settings-row-text";
    document.l10n.setAttributes(text, `${kStrings}-${id}`);
    const button = document.createElement("button");
    button.className = "zen-settings-button";
    document.l10n.setAttributes(button, `${kStrings}-undo`);
    button.addEventListener("click", undo);
    row.append(text, button);
    return row;
  }

  #initPerformance() {
    const row = document.getElementById("zen-settings-hardware-acceleration");
    let wasRecommended = null;
    this.settings.watchPrefs(
      [kRecommendedPerformancePref, kHardwareAccelerationPref],
      () => {
        const isRecommended = Services.prefs.getBoolPref(
          kRecommendedPerformancePref,
          true
        );
        if (
          isRecommended &&
          wasRecommended === false &&
          !Services.prefs.prefIsLocked(kHardwareAccelerationPref)
        ) {
          Services.prefs.clearUserPref(kHardwareAccelerationPref);
        }
        wasRecommended = isRecommended;
        row.hidden =
          isRecommended &&
          !Services.prefs.prefHasUserValue(kHardwareAccelerationPref);
      }
    );
  }
}
