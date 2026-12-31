/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Sites with less protection in Blink tabs, as in Gecko tabs: those the user
 * turned the shield off for, and Mozilla's own lists of sites that bounce
 * tracking or fingerprinting protection would break. ZenEnginePrivacy sends
 * them to the host with the rest of the policy.
 */

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  RemoteSettings: "resource://services-settings/remote-settings.sys.mjs",
});

const BOUNCES = "bounce-tracking-protection-exceptions";
const FINGERPRINTING = "fingerprinting-protection-overrides";
const FPP = "privacy.fingerprintingProtection";
const REMOTE_FPP_PREF = `${FPP}.remoteOverrides.enabled`;
const LOCAL_FPP_PREF = `${FPP}.granularOverrides`;

// The policy goes to the host as one message of at most 64 KiB, and the noise
// list to renderers as a switch.
const MAX_HOSTS = 500;

/** Firefox's names of what the host can leave out -> the host's name. */
const NOISES = {
  AllTargets: ["canvas", "processors"],
  CanvasRandomization: ["canvas"],
  EfficientCanvasRandomization: ["canvas"],
  NavigatorHWConcurrency: ["processors"],
  NavigatorHWConcurrencyTiered: ["processors"],
};

// Nothing that could end the line it is in, or the item.
const isHost = host =>
  typeof host === "string" && /^[a-z0-9._:[\]-]+$/i.test(host);

function siteOf(host) {
  try {
    return Services.eTLD.getBaseDomainFromHost(host);
  } catch {
    return host; // an address, or a name without a dot
  }
}

class nsZenEngineExceptions {
  /** @type {{ bounces: string[], noises: object[] }} Mozilla's lists */
  #remote = { bounces: [], noises: [] };
  #changed = null;

  /** @param {Function} changed called when Mozilla's lists do */
  start(changed) {
    if (!this.#changed) {
      for (let name of [BOUNCES, FINGERPRINTING]) {
        lazy.RemoteSettings(name).on("sync", this.#read);
      }
    }
    this.#changed = changed;
    this.#read();
  }

  stop() {
    if (this.#changed) {
      this.#changed = null;
      for (let name of [BOUNCES, FINGERPRINTING]) {
        lazy.RemoteSettings(name).off("sync", this.#read);
      }
    }
  }

  // Firefox downloads the lists for its own use; this only reads them.
  #read = async () => {
    let get = name =>
      lazy
        .RemoteSettings(name)
        .get({ syncIfEmpty: false })
        .catch(() => []);
    let [bounces, noises] = await Promise.all([
      get(BOUNCES),
      get(FINGERPRINTING),
    ]);
    this.#remote = { bounces: bounces.map(e => e.siteHost), noises };
    this.#changed?.();
  };

  /** Hosts with an "allowed" permission of these types. */
  #allowed(...types) {
    return Services.perms
      .getAllByTypes(types)
      .filter(
        ({ capability, principal }) =>
          capability === Services.perms.ALLOW_ACTION &&
          principal.isContentPrincipal
      )
      .map(({ principal }) => principal.host);
  }

  /** @returns {string[]} "key=value" lines (HOST_PROTOCOL.md, Policy) */
  policyLines() {
    let line = (key, items) => {
      let unique = [...new Set(items)].sort().slice(0, MAX_HOSTS);
      return `${key}=${unique.join(",")}`;
    };
    let hosts = this.#allowed("trackingprotection").filter(isHost);
    let privateHosts = this.#allowed("trackingprotection-pb").filter(isHost);
    let bounces = [
      ...this.#remote.bounces,
      ...this.#allowed("trackingprotection", "cookie").map(siteOf),
    ].filter(isHost);
    let noises = this.#noises();
    let noNoise = host =>
      NOISES.AllTargets.map(noise => `${noise}@${siteOf(host)}`);
    return [
      line("unprotected", hosts),
      line("unprotected.private", privateHosts),
      line("bounce-exceptions", bounces),
      line("noise-exceptions", [...hosts.flatMap(noNoise), ...noises]),
      line("noise-exceptions.private", [
        ...privateHosts.flatMap(noNoise),
        ...noises,
      ]),
    ];
  }

  /**
   * What Mozilla's and the user's overrides turn off for whole sites. Entries
   * for one third party there have no equivalent.
   */
  #noises() {
    let local = [];
    try {
      local = JSON.parse(
        Services.prefs.getStringPref(LOCAL_FPP_PREF, "") || "[]"
      );
    } catch (e) {
      console.error(LOCAL_FPP_PREF, e);
    }
    let remote = Services.prefs.getBoolPref(REMOTE_FPP_PREF, true)
      ? this.#remote.noises.filter(entry => !entry.isBaseline)
      : [];
    return [...remote, ...(Array.isArray(local) ? local : [])]
      .filter(e => !e.thirdPartyDomain && isHost(e.firstPartyDomain))
      .flatMap(({ firstPartyDomain, overrides }) => {
        // In order, as in Firefox: "-AllTargets,+CanvasRandomization".
        let off = new Set();
        for (let part of String(overrides).split(",")) {
          for (let noise of NOISES[part.slice(1)] ?? []) {
            off[part[0] === "-" ? "add" : "delete"](noise);
          }
        }
        return [...off].map(noise => `${noise}@${firstPartyDomain}`);
      });
  }
}

export const gZenEngineExceptions = new nsZenEngineExceptions();
