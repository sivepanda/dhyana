// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

import createSidebarNotification from "chrome://browser/content/zen-components/ZenSidebarNotification.mjs";

const ZEN_UPDATE_PREF = "zen.updates.last-version";
const ZEN_BUILD_ID_PREF = "zen.updates.last-build-id";
const ZEN_UPDATE_SHOW = "zen.updates.show-update-notification";
const ZEN_UPDATE_NOTIFICATION_TIMEOUT_MS = 15000;

export default function checkForZenUpdates() {
  const version = Services.appinfo.version;
  const lastVersion = Services.prefs.getStringPref(ZEN_UPDATE_PREF, "");
  Services.prefs.setStringPref(ZEN_UPDATE_PREF, version);
  if (
    version === lastVersion ||
    gZenUIManager.testingEnabled ||
    !Services.prefs.getBoolPref(ZEN_UPDATE_SHOW, true)
  ) {
    return;
  }
  const updateUrl = Services.prefs.getStringPref(
    "app.releaseNotesURL.prompt",
    ""
  );
  createSidebarNotification({
    headingL10nId: "zen-sidebar-notification-updated-heading",
    autoHideMs: ZEN_UPDATE_NOTIFICATION_TIMEOUT_MS,
    links: [
      {
        url: Services.urlFormatter.formatURL(
          updateUrl.replace("%VERSION%", version)
        ),
        l10nId: "zen-sidebar-notification-updated",
        special: true,
        icon: "chrome://browser/skin/zen-icons/sparkles.svg",
      },
      {
        url: "https://www.zen-browser.app/donate",
        l10nId: "zen-sidebar-notification-donate",
        icon: "chrome://browser/skin/zen-icons/heart-circle-fill.svg",
      },
      {
        action: () => {
          Services.obs.notifyObservers(window, "restart-in-safe-mode");
        },
        l10nId: "zen-sidebar-notification-restart-safe-mode",
        icon: "chrome://browser/skin/zen-icons/security-broken.svg",
      },
    ],
  });
}

export async function createWindowUpdateAnimation() {
  const appID = Services.appinfo.appBuildID;
  if (
    Services.prefs.getStringPref(ZEN_BUILD_ID_PREF, "") === appID ||
    gZenUIManager.testingEnabled
  ) {
    return;
  }
  Services.prefs.setStringPref(ZEN_BUILD_ID_PREF, appID);
  await playWindowSweepAnimation();
}

/**
 * Plays the full-window sweep shown after updates. Also used the first
 * time incoming sync data is applied on this profile.
 */
export async function playWindowSweepAnimation() {
  await gZenWorkspaces.promiseInitialized;
  const appWrapper = document.getElementById("zen-main-app-wrapper");
  const element = document.createElement("div");
  element.id = "zen-update-animation";
  const elementBorder = document.createElement("div");
  elementBorder.id = "zen-update-animation-border";
  requestIdleCallback(() => {
    if (gReduceMotion) {
      return;
    }
    appWrapper.appendChild(element);
    appWrapper.appendChild(elementBorder);
    Promise.all([
      gZenUIManager.motion.animate(
        "#zen-update-animation",
        {
          top: ["100%", "-50%"],
          opacity: [0.5, 1],
        },
        {
          duration: 0.35,
        }
      ),
      gZenUIManager.motion.animate(
        "#zen-update-animation-border",
        {
          "--background-top": ["150%", "-50%"],
        },
        {
          duration: 0.35,
          delay: 0.08,
        }
      ),
    ]).then(() => {
      element.remove();
      elementBorder.remove();
    });
  });
}

const kBuildLocationPref = "zen.updates.builds.location";
const kMaxNotesInNotice = 4;

/**
 * Looks for newer builds of Dhyana while the user has set a location for them.
 * Without one nothing is loaded.
 */
export function watchForBuilds() {
  let notice = null;
  const update = () => {
    if (!notice && Services.prefs.getStringPref(kBuildLocationPref, "")) {
      const { ZenBuildUpdates } = ChromeUtils.importESModule(
        "resource:///modules/zen/updates/ZenBuildUpdates.sys.mjs"
      );
      notice = new BuildNotice(ZenBuildUpdates);
    }
    notice?.updateSchedule();
  };
  Services.prefs.addObserver(kBuildLocationPref, update);
  window.addEventListener(
    "unload",
    () => {
      Services.prefs.removeObserver(kBuildLocationPref, update);
      notice?.destroy();
    },
    { once: true }
  );
  update();
}

/** Shows this window's notice about a newer build, from the first to the end. */
class BuildNotice {
  #updates;
  #notification = null;

  constructor(updates) {
    this.#updates = updates;
    Services.obs.addObserver(this, updates.CHANGED_TOPIC);
    Services.obs.addObserver(this, updates.NOTICE_TOPIC);
  }

  destroy() {
    Services.obs.removeObserver(this, this.#updates.CHANGED_TOPIC);
    Services.obs.removeObserver(this, this.#updates.NOTICE_TOPIC);
  }

  updateSchedule() {
    if (!Services.prefs.getStringPref(kBuildLocationPref, "")) {
      this.#updates.stop();
    } else if (!gZenUIManager.testingEnabled) {
      this.#updates.start();
    }
  }

  observe(subject, topic) {
    if (topic == this.#updates.CHANGED_TOPIC) {
      this.#update();
      return;
    }
    const request = subject.wrappedJSObject;
    if (request.window == window) {
      request.shown = this.#show();
    }
  }

  #show() {
    if (gZenVerticalTabsManager.isLittleWindow) {
      return false;
    }
    this.#notification?.remove();
    this.#notification = createSidebarNotification(this.#content);
    if (this.#notification) {
      return true;
    }
    // A collapsed sidebar has no room for it.
    gZenUIManager.showToast(
      this.#updates.error
        ? "zen-build-update-failed-toast"
        : "zen-build-update-toast",
      {
        timeout: ZEN_UPDATE_NOTIFICATION_TIMEOUT_MS,
        button: {
          id: "zen-build-update-toast-button",
          l10nId: "zen-build-update-toast-button",
          command: () => this.#openSettings(),
        },
      }
    );
    return true;
  }

  #update() {
    if (!this.#notification?.isConnected) {
      return;
    }
    if (!this.#updates.build && !this.#updates.error) {
      this.#hide();
      return;
    }
    Object.assign(this.#notification, this.#content);
  }

  #hide() {
    this.#notification?.remove();
    this.#notification = null;
  }

  #openSettings() {
    ChromeUtils.importESModule(
      "resource:///modules/zen/settings/ZenSettings.sys.mjs"
    ).ZenSettings.open("general");
  }

  /** What the notice says and offers in the current state. */
  get #content() {
    const updates = this.#updates;
    const kIcons = "chrome://browser/skin/zen-icons";
    const settings = {
      l10nId: "zen-build-update-settings",
      icon: `${kIcons}/settings.svg`,
      action: () => {
        this.#hide();
        this.#openSettings();
      },
    };
    const install = {
      l10nId: "zen-build-update-install",
      icon: `${kIcons}/sparkles.svg`,
      special: true,
      action: () => updates.install(),
    };
    if (updates.phase == "preparing" || updates.phase == "restarting") {
      const isPreparing = updates.phase == "preparing";
      const cancel = {
        l10nId: "zen-build-update-cancel",
        icon: `${kIcons}/close.svg`,
        action: () => updates.cancel(),
      };
      let heading = "restarting";
      if (isPreparing) {
        heading = updates.progress === null ? "preparing" : "downloading";
      }
      return {
        headingL10nId: `zen-build-update-${heading}-heading`,
        headingL10nArgs: { percent: updates.progress ?? 0 },
        lines: isPreparing
          ? [{ l10nId: "zen-build-update-preparing-note" }]
          : [],
        links: isPreparing ? [cancel] : [],
        // It would restart without a word.
        onClose: () => updates.cancel(),
      };
    }
    if (updates.error && updates.errorDuring != "check") {
      return {
        headingL10nId:
          updates.errorDuring == "rollback"
            ? "zen-build-update-rollback-failed-heading"
            : "zen-build-update-failed-heading",
        lines: [{ l10nId: updates.errorL10nId }],
        links: [settings],
        onClose: () => updates.dismiss(),
      };
    }
    return {
      headingL10nId: "zen-build-update-ready-heading",
      lines: [
        {
          l10nId: "zen-build-update-ready-date",
          l10nArgs: { date: updates.formatBuildDate(updates.build.id) },
        },
        ...updates.build.notes.slice(0, kMaxNotesInNotice),
      ],
      links: [
        install,
        {
          l10nId: "zen-build-update-later",
          icon: `${kIcons}/close.svg`,
          action: () => {
            updates.dismiss();
            this.#hide();
          },
        },
      ],
      onClose: () => updates.dismiss(),
    };
  }
}
