/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Stand-ins for blocked trackers in Blink tabs: what Gecko's webcompat
 * extension (SmartBlock) does in Gecko tabs, with that extension's own list
 * and files, read when they are needed. So an update of either also counts
 * here. Rules as in its lib/shims.js.
 *
 * ZenEnginePrivacy asks standInFor() about each request it blocks. The host
 * answers the request with the file; the tracker's server hears nothing.
 * Embeds (posts, comments, videos) also get a placeholder: the extension's
 * scripts run in the isolated world of the page's frame, with browser.runtime
 * replaced by messages to this module ("standIn" in HOST_PROTOCOL.md).
 */

import { AppConstants } from "resource://gre/modules/AppConstants.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  RemoteSettings: "resource://services-settings/remote-settings.sys.mjs",
  gZenEnginePrivacy:
    "resource:///modules/zen/enginetabs/ZenEnginePrivacy.sys.mjs",
});
ChromeUtils.defineLazyGetter(
  lazy,
  "l10n",
  () => new Localization(["browser/zen-engine-tabs.ftl"], true)
);

const EXTENSION_ID = "webcompat@mozilla.org";
const COLLECTION = "webcompat-interventions";
const PREFS = "extensions.webcompat.";
const WEBCOMPAT_PREF = "privacy.antitracking.enableWebcompat";
const PRIVATE_GONE = "last-pb-context-exited";
const LOGOS = "https://smartblock.firefox.etp/";
const MAX_REDIRECTS = 4;

/** DHYANA_TRACKER_KIND_* -> webRequest's types. */
const KINDS = [undefined, "script", "xmlhttprequest", "sub_frame", "image"];

const MIME_TYPES = {
  html: "text/html",
  js: "text/javascript",
  mjs: "text/javascript",
  png: "image/png",
  svg: "image/svg+xml",
  txt: "text/plain",
  xml: "text/xml",
};

/** What the extension's content scripts expect, on top of send(json). */
const PAGE_START = `(send => {
  "use strict";
  const listeners = [];
  const waiting = new Map();
  let lastId = 0;
  const browser = {
    runtime: {
      onMessage: { addListener: listener => listeners.push(listener) },
      sendMessage: message => new Promise(resolve => {
        waiting.set(++lastId, resolve);
        send(JSON.stringify({ ...message, shimId: SHIM_ID, id: lastId }));
      }),
    },
  };
  // This world has no wrappers to look through.
  const exportFunction = f => f;
  if (!("wrappedJSObject" in Element.prototype)) {
    Object.defineProperty(Element.prototype, "wrappedJSObject", {
      get() { return this; },
    });
  }
`;
const PAGE_END = `
  return json => {
    const message = JSON.parse(json);
    if (message.shimId !== SHIM_ID) {
      return;
    }
    if (message.id) {
      waiting.get(message.id)?.(message.response);
      waiting.delete(message.id);
    } else {
      listeners.forEach(listener => listener(message));
    }
  };
})`;

/** Which of Firefox's branches this is, as the extension finds out. */
function branch() {
  let version = AppConstants.MOZ_APP_VERSION_DISPLAY;
  if (version.includes("a")) {
    return "nightly";
  }
  if (version.includes("b")) {
    return "beta";
  }
  return version.includes("esr") ? "esr" : "stable";
}

const bool = (name, fallback) => Services.prefs.getBoolPref(name, fallback);

/** "1.2.3" parts as numbers, for the extension's own comparison. */
function isNewer(a, b) {
  return Services.vc.compare(String(a), String(b)) > 0;
}

function base64(buffer) {
  let bytes = new Uint8Array(buffer);
  let text = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(text);
}

class nsZenEngineStandIns {
  /** @type {Promise<object[]>|null} */
  #shims = null;
  /** The extension's files: which build of it they are from, and their text. */
  #base = null;
  #testList = "";
  #files = new Map();
  /** "shimId" -> hosts the user allowed it on; until the browser quits. */
  #allowed = { normal: new Map(), private: new Map() };
  #watching = false;

  /**
   * What a request that is to be blocked gets instead.
   *
   * @param {object} request
   * @param {string} request.url
   * @param {number} request.kind DHYANA_TRACKER_KIND_*
   * @param {string} request.topHost the host of the page in the tab
   * @param {boolean} request.isPrivate
   * @returns {Promise<true|string|null>} true: let it go, the user allowed it.
   *   A string: the text of the verdict (HOST_PROTOCOL.md). null: block it.
   */
  async standInFor({ url, kind, topHost, isPrivate }) {
    let shims = (await this.#load()).filter(shim => this.#isEnabled(shim));
    if (bool(WEBCOMPAT_PREF, false)) {
      let allowed = this.#allowed[isPrivate ? "private" : "normal"];
      if (
        shims.some(
          shim =>
            allowed.get(shim.id)?.has(topHost) && shim.unblocks.matches(url)
        )
      ) {
        return true;
      }
    }
    let type = KINDS[kind];
    if (!type) {
      return null;
    }
    // A target may be another address that has a stand-in of its own.
    for (let i = 0; i < MAX_REDIRECTS; i++) {
      let [shim, target] = this.#find(shims, url, type, topHost, isPrivate);
      if (!shim) {
        return null;
      }
      if (!/^https?:/.test(target)) {
        return this.#answer(shim, target);
      }
      url = target;
    }
    return null;
  }

  #find(shims, url, type, topHost, isPrivate) {
    for (let shim of shims) {
      if (
        shim.notHosts?.includes(topHost) ||
        (shim.hosts && !shim.hosts.includes(topHost)) ||
        (shim.onlyIfPrivateBrowsing && !isPrivate)
      ) {
        continue;
      }
      let match = shim.entries.find(
        entry => entry.types.includes(type) && entry.matcher.matches(url)
      );
      let target = match?.target ?? (match && shim.file);
      if (target) {
        return [shim, target];
      }
    }
    return [null, null];
  }

  async #answer(shim, file) {
    let extension = file.slice(file.lastIndexOf(".") + 1);
    let mime = MIME_TYPES[extension];
    if (!mime) {
      return null;
    }
    let isText = extension !== "png";
    let body = await this.#read(`shims/${file}`, isText);
    let script = shim.isSmartblockEmbedShim
      ? await this.#embedScript(shim)
      : "";
    let length = new TextEncoder().encode(body).length;
    return `${mime}${isText ? "" : ";base64"}\n${length}\n${body}${script}`;
  }

  /** The extension's scripts for one embed, as `send => command`. */
  async #embedScript(shim) {
    let [helper, script] = await Promise.all([
      this.#read("lib/smartblock_embeds_helper.js"),
      this.#read(`shims/${shim.runFirst}`),
    ]);
    // Gecko redirects these addresses. Here nothing should ask for them.
    for (let logo of shim.logos ?? []) {
      let picture = await this.#read(`shims/${logo}`, false);
      script = script.replaceAll(
        LOGOS + logo,
        `data:${MIME_TYPES.svg};base64,${picture}`
      );
    }
    return (
      PAGE_START.replaceAll("SHIM_ID", JSON.stringify(shim.id)) +
      `${helper}\n${script}\n` +
      PAGE_END.replaceAll("SHIM_ID", JSON.stringify(shim.id))
    );
  }

  // The extension
  // -------------

  #isEnabled(shim) {
    if (!bool(`${PREFS}enable_shims`, true)) {
      return false;
    }
    let pref = `${PREFS}disabled_shims.${shim.id}`;
    if (Services.prefs.getPrefType(pref) === Services.prefs.PREF_BOOL) {
      return !bool(pref, false);
    }
    return (
      !shim.disabled &&
      ["all", "desktop"].includes(shim.platform ?? "all") &&
      // As the extension has it: any branch that isn't this one turns it off.
      !shim.branches?.some(supported => {
        let [name, platform] = supported.split(":");
        return (platform && platform !== "desktop") || name !== branch();
      }) &&
      !(
        shim.isSmartblockEmbedShim &&
        !bool(`${PREFS}smartblockEmbeds.enabled`, true)
      )
    );
  }

  /** The list, of the extension or of a later update of it. */
  #load() {
    let policy = WebExtensionPolicy.getByID(EXTENSION_ID);
    let base = policy?.active ? policy.extension?.rootURI : null;
    let testList = Cu.isInAutomation
      ? Services.prefs.getStringPref(`${PREFS}test_shims`, "")
      : "";
    if (base?.spec !== this.#base?.spec || testList !== this.#testList) {
      this.#base = base;
      this.#testList = testList;
      this.#shims = null;
      this.#files.clear();
    }
    if (!base) {
      return Promise.resolve([]);
    }
    if (!this.#watching) {
      this.#watching = true;
      Services.obs.addObserver(this, PRIVATE_GONE);
      lazy.RemoteSettings(COLLECTION).on("sync", () => {
        this.#shims = null;
        lazy.gZenEnginePrivacy.forgetVerdicts();
      });
    }
    this.#shims ??= this.#readList(policy.extension.version).catch(e => {
      console.error("No stand-ins for blocked trackers", e);
      return [];
    });
    return this.#shims;
  }

  async #readList(version) {
    let list;
    if (this.#testList) {
      list = JSON.parse(this.#testList);
    } else {
      let [update] = await lazy
        .RemoteSettings(COLLECTION)
        .get({ syncIfEmpty: false })
        .catch(() => []);
      if (update?.shims && isNewer(update.version, version)) {
        list = update.shims;
      } else {
        // A script that only defines the list; it gets nothing to work with.
        let sandbox = new Cu.Sandbox(null, { wantComponents: false });
        list = JSON.parse(
          Cu.evalInSandbox(
            `${await this.#read("data/shims.js")};JSON.stringify(AVAILABLE_SHIMS)`,
            sandbox
          )
        );
        Cu.nukeSandbox(sandbox);
      }
    }
    return list.flatMap(shim => {
      try {
        return [this.#prepare(shim)];
      } catch (e) {
        console.error(`Stand-in ${shim.id}`, e);
        return [];
      }
    });
  }

  #prepare(shim) {
    let unblocks = (shim.unblocksOnOptIn ?? [])
      .filter(entry => entry.branches?.includes(branch()) ?? true)
      .flatMap(entry => entry.patterns ?? [entry]);
    return {
      ...shim,
      unblocks: new MatchPatternSet(unblocks),
      entries: (shim.matches ?? []).map(match => {
        let { patterns, types, target } = match.types
          ? match
          : { patterns: [match], types: ["script"] };
        return { types, target, matcher: new MatchPatternSet(patterns) };
      }),
    };
  }

  #read(path, isText = true) {
    let key = `${path} ${isText}`;
    let file = this.#files.get(key);
    if (!file) {
      file = fetch(this.#base.resolve(path)).then(async response =>
        isText ? response.text() : base64(await response.arrayBuffer())
      );
      file.catch(() => this.#files.delete(key));
      this.#files.set(key, file);
    }
    return file;
  }

  // Placeholders
  // ------------

  /** "standIn" from the host: a placeholder's script has a question. */
  async standIn(browser, { frame, json }) {
    let { id, shimId, message } = JSON.parse(json);
    let shim = (await this.#load()).find(s => s.id === shimId);
    // The page can't reach these scripts, but its process could lie.
    if (
      !shim?.isSmartblockEmbedShim ||
      !this.#isEnabled(shim) ||
      !shim.needsShimHelpers?.includes(message)
    ) {
      return;
    }
    let tell = body =>
      browser.sendUIMessage("standIn", {
        frame,
        json: JSON.stringify({ shimId, ...body }),
      });
    let win = browser.documentGlobal;
    let host = browser.currentURI.displayHost;
    let name =
      win.gProtectionsHandler?.smartblockEmbedInfo.find(
        info => info.shimId === shimId
      )?.displayName ?? shim.name;
    let response;
    switch (message) {
      case "shouldShowEmbedContentInPlaceholders":
        response = true;
        break;
      case "smartblockGetFluentString":
        response = await win.document.l10n.formatValues([
          { id: "smartblock-placeholder-title", args: { trackername: name } },
          { id: "smartblock-placeholder-desc" },
          {
            id: "smartblock-placeholder-button-text",
            args: { websitehost: host },
          },
          { id: "smartblock-placeholder-content-header" },
        ]);
        break;
      case "embedClicked":
        this.#ask(browser, { name, host }, () => {
          this.#allow(shimId, browser);
          tell({ topic: "smartblock:unblock-embed" });
        });
        break;
    }
    tell({ id, response });
  }

  /** In Firefox's own UI, because a page can trick users into a click. */
  #ask(browser, args, allow) {
    let [message, warning, yes, no] = lazy.l10n.formatMessagesSync([
      { id: "zen-engine-embed-allow", args: { ...args, host: "<>" } },
      { id: "zen-engine-embed-allow-warning", args },
      { id: "zen-engine-embed-allow-button" },
      { id: "zen-engine-embed-block-button" },
    ]);
    let button = ({ attributes }, callback) => ({
      label: attributes.find(a => a.name === "label").value,
      accessKey: attributes.find(a => a.name === "accesskey").value,
      callback,
    });
    let uri = browser.currentURI;
    browser.documentGlobal.PopupNotifications.show(
      browser,
      "zen-engine-embed",
      message.value,
      "default-notification-icon",
      button(yes, () => {
        // Still the page that asked.
        if (browser.currentURI.equalsExceptRef(uri)) {
          allow();
        }
      }),
      [button(no, () => {})],
      { name: args.host, hintText: warning.value, displayURI: false }
    );
  }

  #allow(shimId, browser) {
    this.#allowed[browser.isPrivate ? "private" : "normal"]
      .getOrInsertComputed(shimId, () => new Set())
      .add(browser.currentURI.host);
    lazy.gZenEnginePrivacy.forgetVerdicts();
  }

  observe(_subject, topic) {
    if (topic === PRIVATE_GONE && this.#allowed.private.size) {
      this.#allowed.private.clear();
      lazy.gZenEnginePrivacy.forgetVerdicts();
    }
  }
}

export const gZenEngineStandIns = new nsZenEngineStandIns();
