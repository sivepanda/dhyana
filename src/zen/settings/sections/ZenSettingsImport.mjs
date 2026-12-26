/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  ZenProfileImport: "resource:///modules/zen/ZenProfileImport.sys.mjs",
});

const kImportChangedTopic = "zen-profile-import-changed";

const $ = id => document.getElementById(`zen-settings-import-${id}`);

export class ZenSettingsImport {
  #profiles = [];
  #controller = null;
  #isReady = false;

  constructor(settings) {
    this.settings = settings;
    settings.watchTopics([kImportChangedTopic], () => this.#updatePrevious());
    this.#updatePrevious();

    // Also what Escape does.
    this.#dialog.addEventListener("close", () => this.#controller?.abort());
    window.addEventListener("unload", () => this.#controller?.abort(), {
      once: true,
    });
    this.#dialog.addEventListener("change", () => this.#updateStartButton());
  }

  get actions() {
    return {
      "import-open-dialog": () => this.#openDialog(),
      "import-close-dialog": () => this.#dialog.close(),
      "import-choose-folder": () => this.#chooseFolder(),
      "import-start": () => this.#start(),
      "import-go-back": () => this.#goBack(),
      "import-delete-previous": () => this.#deletePrevious(),
    };
  }

  get #dialog() {
    return $("dialog");
  }

  get #selectedProfile() {
    const checked = $("profiles").querySelector("input:checked");
    return this.#profiles[checked?.value];
  }

  get #toNewProfile() {
    return (
      this.#dialog.querySelector(
        "input[name='zen-settings-import-target']:checked"
      ).value == "new"
    );
  }

  async #openDialog() {
    this.#isReady = false;
    this.#showStep("choose");
    this.#showError(null);
    this.#setProfiles([]);
    $("none").hidden = true;
    this.#dialog.showModal();
    const profiles = await lazy.ZenProfileImport.getProfiles();
    // A folder may have been chosen in the meantime.
    if (!this.#profiles.length) {
      this.#setProfiles(profiles);
      $("none").hidden = !!profiles.length;
    }
  }

  #setProfiles(profiles) {
    this.#profiles = profiles;
    $("profiles").replaceChildren(
      ...profiles.map((profile, index) => {
        const row = document.createElement("label");
        row.className = "zen-settings-row";
        const input = document.createElement("input");
        input.type = "radio";
        input.name = "zen-settings-import-profile";
        input.value = index;
        input.checked = !index;
        const text = document.createElement("span");
        text.className = "zen-settings-row-text";
        const name = document.createElement("span");
        name.textContent = profile.name;
        const path = document.createElement("span");
        path.className =
          "zen-settings-row-description zen-settings-import-path";
        path.textContent = profile.path;
        text.append(name, path);
        row.append(input, text);
        return row;
      })
    );
    this.#updateStartButton();
  }

  #updateStartButton() {
    const button = $("start");
    button.disabled = !this.#isReady && !this.#selectedProfile;
    let l10nId = "zen-settings-import-start";
    if (this.#isReady) {
      l10nId = "zen-import-restart";
    } else if (this.#toNewProfile) {
      l10nId = "zen-settings-import-start-new";
    }
    document.l10n.setAttributes(button, l10nId);
  }

  async #chooseFolder() {
    const profiles = await lazy.ZenProfileImport.pickFolder(window);
    if (!profiles) {
      return;
    }
    this.#showError(null);
    $("none").hidden = true;
    this.#setProfiles(profiles);
  }

  #showStep(step) {
    this.#dialog.dataset.step = step;
    $("start").hidden = step == "progress";
  }

  #showError(error) {
    const element = $("error");
    element.hidden = !error;
    if (error) {
      document.l10n.setAttributes(
        element,
        ...lazy.ZenProfileImport.getErrorL10n(error)
      );
    }
  }

  #showProgress({ phase, progress }) {
    const status = $("status");
    const bar = $("bar");
    if (phase == "waiting") {
      bar.removeAttribute("value");
    } else {
      bar.value = progress;
    }
    const l10nId =
      phase == "ready"
        ? "zen-import-progress-restarting"
        : `zen-import-progress-${phase}`;
    if (status.dataset.l10nId != l10nId) {
      document.l10n.setAttributes(status, l10nId);
    }
  }

  async #start() {
    if (this.#isReady) {
      lazy.ZenProfileImport.restart();
      return;
    }
    const profile = this.#selectedProfile;
    if (!profile || this.#controller) {
      return;
    }
    const toNewProfile = this.#toNewProfile;
    this.#controller = new AbortController();
    this.#showError(null);
    this.#showProgress({ phase: "copying", progress: 0 });
    this.#showStep("progress");
    try {
      const result = await lazy.ZenProfileImport.import({
        ...profile,
        toNewProfile,
        signal: this.#controller.signal,
        onProgress: state => {
          if (!(toNewProfile && state.phase == "ready")) {
            this.#showProgress(state);
          }
        },
      });
      this.#controller = null;
      if (toNewProfile) {
        this.#dialog.close();
        lazy.ZenProfileImport.openProfile(result.profile);
        return;
      }
      // Something may still keep the browser from quitting.
      this.#isReady = true;
      this.#updateStartButton();
      $("start").hidden = false;
      lazy.ZenProfileImport.restart();
    } catch (ex) {
      this.#controller = null;
      if (ex.code != "cancelled") {
        this.#showStep("choose");
        this.#showError(ex);
      }
    }
  }

  async #updatePrevious() {
    const status = await lazy.ZenProfileImport.getStatus();
    $("previous").hidden = !status.hasPrevious;
    if (status.hasPrevious) {
      document.l10n.setAttributes(
        $("previous-label"),
        "zen-settings-import-previous",
        { date: status.date }
      );
    }
  }

  async #confirm(prefix) {
    const [title, body, confirmLabel, cancelLabel] =
      await document.l10n.formatValues([
        `${prefix}-title`,
        `${prefix}-body`,
        `${prefix}-confirm`,
        "zen-import-cancel",
      ]);
    return this.settings.confirm(title, body, confirmLabel, cancelLabel);
  }

  async #goBack() {
    if (await this.#confirm("zen-settings-import-go-back")) {
      await lazy.ZenProfileImport.undo();
      lazy.ZenProfileImport.restart();
    }
  }

  async #deletePrevious() {
    if (await this.#confirm("zen-settings-import-delete")) {
      await lazy.ZenProfileImport.deletePrevious();
    }
  }
}
