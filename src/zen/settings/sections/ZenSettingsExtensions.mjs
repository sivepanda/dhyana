/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** The Chrome extensions of Blink tabs: adding, turning off, removing them. */

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  BrowserWindowTracker: "resource:///modules/BrowserWindowTracker.sys.mjs",
  gZenEngineExtensions:
    "resource:///modules/zen/enginetabs/ZenEngineExtensions.sys.mjs",
  gZenEngineExtensionsUI:
    "resource:///modules/zen/enginetabs/ZenEngineExtensionsUI.sys.mjs",
  gZenEngineManager:
    "resource:///modules/zen/enginetabs/ZenEngineManager.sys.mjs",
});

const kPref = "zen.engines.blink.extensions.enabled";
const kTopic = "zen-engine-extensions-changed";
const kPane = "engine-extensions";
const kDefaultIcon = "chrome://browser/skin/zen-icons/extension.svg";
const kStrings = "zen-settings-window-engine-extensions";

export class ZenSettingsExtensions {
  constructor(settings) {
    this.settings = settings;
    // Only in builds with Blink.
    if (!lazy.gZenEngineManager.getBackend("blink")) {
      return;
    }
    document.querySelector(
      `.zen-settings-category[data-pane="${kPane}"]`
    ).hidden = false;

    const form = document.getElementById("zen-settings-extensions-add");
    form.addEventListener("submit", event => {
      event.preventDefault();
      this.#add();
    });
    document
      .getElementById("zen-settings-extensions-list")
      .addEventListener("click", event => this.#onClick(event));
    document
      .getElementById("zen-settings-extensions-list")
      .addEventListener("toggle", event => this.#onToggle(event));
    document
      .getElementById("zen-settings-extensions-failures")
      .addEventListener("click", event => {
        const row = event.target.closest("[data-id]");
        if (row && event.target.closest("button")) {
          lazy.gZenEngineExtensions.dismissFailure(row.dataset.id);
        }
      });
    this.settings.watchTopics([kTopic], () => this.#update());
    this.settings.watchPrefs([kPref], () => this.#update());
  }

  onPaneShown(pane) {
    if (pane == kPane) {
      this.#update();
    }
  }

  /** Nothing is read from disk before the pane is looked at. */
  #update() {
    if (this.settings.currentPane != kPane) {
      return;
    }
    const extensions = lazy.gZenEngineExtensions;
    document.getElementById("zen-settings-extensions-later").hidden =
      !lazy.gZenEngineManager.isInitialized("blink") ||
      extensions.enabled == extensions.isOn;

    const items = extensions.list();
    const list = document.getElementById("zen-settings-extensions-list");
    const focused = document.activeElement?.dataset.action;
    const focusedId = document.activeElement?.closest("[data-id]")?.dataset.id;
    list.replaceChildren(...items.map(item => this.#createItem(item)));
    if (focused && focusedId) {
      list
        .querySelector(`[data-id="${focusedId}"] [data-action="${focused}"]`)
        ?.focus();
    }
    document.getElementById("zen-settings-extensions-none").hidden =
      !!items.length;

    const failures = document.getElementById(
      "zen-settings-extensions-failures"
    );
    const failed = extensions.failures;
    failures.hidden = !failed.length;
    failures
      .querySelector(".zen-settings-card")
      .replaceChildren(...failed.map(failure => this.#createFailure(failure)));
  }

  #element(name, className, l10nId) {
    const element = document.createElement(name);
    element.className = className;
    if (l10nId) {
      document.l10n.setAttributes(element, l10nId);
    }
    return element;
  }

  #createItem(item) {
    const card = this.#element("div", "zen-settings-card");
    card.dataset.id = item.id;
    card.role = "listitem";

    const main = this.#element("div", "zen-settings-row");
    const icon = this.#element("img", "zen-settings-row-icon");
    icon.src = item.icon || kDefaultIcon;
    icon.alt = "";
    const text = this.#element("span", "zen-settings-row-text");
    const name = this.#element("strong", "");
    name.textContent = `${item.name} ${item.version}`;
    const detail = this.#element("div", "zen-settings-extension-detail");
    if (item.blocked) {
      document.l10n.setAttributes(detail, `${kStrings}-blocked`);
    } else if (item.needsApproval) {
      document.l10n.setAttributes(detail, `${kStrings}-waiting`);
    } else {
      detail.textContent = item.description;
    }
    text.append(name, detail);
    main.append(icon, text);
    if (item.needsApproval && !item.blocked) {
      main.append(this.#createButton("review"));
    } else {
      const toggle = this.#element(
        "moz-toggle",
        "zen-settings-toggle",
        `${kStrings}-toggle`
      );
      toggle.dataset.action = "enabled";
      toggle.pressed = item.enabled && !item.blocked;
      toggle.disabled = item.blocked;
      main.append(toggle);
    }

    const more = this.#element("div", "zen-settings-row");
    const label = this.#element("label", "zen-settings-row-text");
    const box = this.#element("input", "");
    box.type = "checkbox";
    box.checked = item.private;
    box.dataset.action = "private";
    label.append(box, this.#element("span", "", `${kStrings}-private`));
    more.append(label);
    if (item.optionsUrl && item.enabled && !item.needsApproval) {
      more.append(this.#createButton("options"));
    }
    const remove = this.settings.createIconButton(
      "trash",
      `${kStrings}-remove`
    );
    remove.dataset.action = "remove";
    more.append(remove);

    card.append(main, more);
    return card;
  }

  #createButton(action) {
    const button = this.#element(
      "button",
      "zen-settings-button",
      `${kStrings}-${action}`
    );
    button.dataset.action = action;
    return button;
  }

  #createFailure({ id, reason }) {
    const row = this.#element("div", "zen-settings-row");
    row.dataset.id = id;
    row.role = "listitem";
    const text = this.#element("span", "zen-settings-row-text");
    const name = this.#element("code", "");
    name.textContent = id;
    text.append(
      name,
      this.#element(
        "div",
        "zen-settings-extension-detail",
        `zen-engine-extensions-error-${reason}`
      )
    );
    row.append(
      text,
      this.settings.createIconButton("close", `${kStrings}-dismiss`)
    );
    return row;
  }

  #status(l10nId) {
    const status = document.getElementById("zen-settings-extensions-status");
    status.hidden = !l10nId;
    if (l10nId) {
      document.l10n.setAttributes(status, l10nId);
    }
  }

  async #add() {
    const field = document.getElementById("zen-settings-extensions-link");
    const id = lazy.gZenEngineExtensions.idFrom(field.value);
    if (!id) {
      this.#status(`${kStrings}-add-invalid`);
      return;
    }
    this.#status(`${kStrings}-adding`);
    if (await lazy.gZenEngineExtensionsUI.install(window, id)) {
      field.value = "";
    }
    this.#status(null);
  }

  #onToggle(event) {
    const id = event.target.closest("[data-id]")?.dataset.id;
    if (id && event.target.dataset.action == "enabled") {
      lazy.gZenEngineExtensions.setEnabled(id, event.target.pressed);
    }
  }

  async #onClick(event) {
    const id = event.target.closest("[data-id]")?.dataset.id;
    const control = event.target.closest("[data-action]");
    const item = id && control && lazy.gZenEngineExtensions.get(id);
    if (!item) {
      return;
    }
    switch (control.dataset.action) {
      case "private":
        lazy.gZenEngineExtensions.setPrivate(id, control.checked);
        break;
      case "review":
        try {
          await lazy.gZenEngineExtensions.approve(id, window);
        } catch (e) {
          this.#status(`zen-engine-extensions-error-${e.reason ?? "unknown"}`);
        }
        break;
      case "options": {
        const win = lazy.BrowserWindowTracker.getTopWindow({ private: false });
        if (win) {
          lazy.gZenEngineExtensions.openPage(win, item.optionsUrl);
          win.focus();
        }
        break;
      }
      case "remove":
        this.#remove(item);
        break;
    }
  }

  async #remove({ id, name }) {
    const [title, body, confirmLabel, cancelLabel] =
      await document.l10n.formatValues([
        { id: `${kStrings}-remove-title` },
        { id: `${kStrings}-remove-body`, args: { name } },
        { id: `${kStrings}-remove-confirm` },
        { id: `${kStrings}-remove-cancel` },
      ]);
    if (this.settings.confirm(title, body, confirmLabel, cancelLabel)) {
      lazy.gZenEngineExtensions.remove(id);
    }
  }
}
