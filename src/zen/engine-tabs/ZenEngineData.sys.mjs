/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Clears Blink's data whenever Zen clears its own: Clear history, forgetting
 * a site, clearing on exit, removing a container. Firefox's ClearDataService
 * calls it (our marked lines there), only if <profile>/engines/blink exists.
 *
 * A running host clears what it can (CLEAR_DATA in HOST_PROTOCOL.md). Stock
 * CEF can't clear all storage while it runs, so what is left goes with the
 * files: at once if no Blink tab is open, otherwise when the host stops. That
 * plan is written down first, so a crash doesn't lose it.
 */

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  AsyncShutdown: "resource://gre/modules/AsyncShutdown.sys.mjs",
  gZenEngineManager:
    "resource:///modules/zen/enginetabs/ZenEngineManager.sys.mjs",
  setTimeout: "resource://gre/modules/Timer.sys.mjs",
  gZenEnginePrivacy: "resource:///modules/zen/enginetabs/ZenEnginePrivacy.sys.mjs",
});

const PENDING_FILE = "clear-on-stop.json";

// A kind only for that file: the cookies of sites the user didn't except from
// clearing on exit.
const COOKIES_EXCEPT = "cookies-except";
const OTHER_COOKIES = /^(Extension Cookies|Trust Tokens)/;

// DHYANA_CLEAR_*
const DONE = 1;

// Files and folders in a Chromium profile, by kind. "history" is everything
// else, except what the user made or installed.
const FILES = {
  cookies: /^(Cookies|Network|Extension Cookies|Trust Tokens)/,
  storage:
    /^(Local Storage|Session Storage|IndexedDB|Service Worker|File System|WebStorage|SharedStorage|Shared Dictionary|shared_proto_db|blob_storage|databases|Storage|QuotaManager|InterestGroups|PrivateAggregation)/,
  cache: /^(Cache|Code Cache|GPUCache|Dawn\w*Cache|Media Cache)/,
};
// Where the host keeps what it was told about extensions. While it is there,
// an extension's data isn't cleared with the sites': it goes with the extension.
const EXTENSION_POLICY = "extension-policy";
const KEEP =
  /^(Custom Dictionary|Extensions|(DNR )?Extension (State|Rules|Scripts)|Local Extension Settings|Sync Extension Settings|Managed Extension Settings)/;

function matches(kind, name) {
  if (kind === "history") {
    return !KEEP.test(name) && !Object.values(FILES).some(re => re.test(name));
  }
  return FILES[kind]?.test(name) ?? false;
}

/**
 * Whether a host's data survives clearing on exit, as the Sanitizer decides it
 * for a principal. Null if no site is excepted.
 */
function exceptedFromClearing() {
  let hostsOf = (type, capability) =>
    Services.perms
      .getAllByTypes([type])
      .filter(p => p.capability === capability && p.principal.isContentPrincipal)
      .map(p => p.principal.host);
  let kept = hostsOf(
    "persist-data-on-shutdown",
    Ci.nsIPermissionManager.ALLOW_ACTION
  );
  if (!kept.length) {
    return null;
  }
  let session = hostsOf("cookie", Ci.nsICookiePermission.ACCESS_SESSION);
  let within = (host, root) => host === root || host.endsWith(`.${root}`);
  return host =>
    !session.some(s => within(host, s)) &&
    kept.some(k => within(host, k) || within(k, host));
}

class nsZenEngineData {
  /** Requests of one ClearDataService call, by scope. */
  #batches = new Map();
  /** Clears run one after another. */
  #last = Promise.resolve();

  get #root() {
    return lazy.gZenEngineManager.engineRootDir("blink");
  }

  // ClearDataService's cleaner methods, with the kind of data first
  // ---------------------------------------------------------------

  deleteAll(kind) {
    return this.#request(kind, {});
  }

  deleteByHost(kind, host, originAttributes) {
    return this.#request(kind, {
      site: host,
      context: originAttributes?.userContextId,
    });
  }

  async deleteByPrincipal(kind, principal, isUserRequest) {
    if (
      principal.isContentPrincipal &&
      principal.host &&
      this.#worthwhile(isUserRequest)
    ) {
      await this.deleteByHost(kind, principal.host, principal.originAttributes);
    }
  }

  async deleteBySite(kind, site, pattern, isUserRequest) {
    // Private views keep nothing, and end with their last tab.
    if (!pattern?.privateBrowsingId && this.#worthwhile(isUserRequest)) {
      await this.deleteByHost(kind, site, pattern);
    }
  }

  deleteByRange(kind, from) {
    return this.#request(kind, { from: Math.floor(from / 1000) });
  }

  /** A container was removed. */
  async deleteByOriginAttributes(kind, patternString) {
    let { userContextId } = JSON.parse(patternString);
    if (userContextId) {
      await this.#request(kind, { context: userContextId });
    }
  }

  /** Set by clearOnExit() until a host runs again. */
  #nothingLeft = false;

  /**
   * Gecko's own cleanup of trackers doesn't start Chromium, and neither does
   * clearing on exit, which asks for one site after the other.
   */
  #worthwhile(isUserRequest) {
    return (
      lazy.gZenEngineManager.isInitialized("blink") ||
      (isUserRequest && !this.#nothingLeft)
    );
  }

  /**
   * "Clear cookies and site data on exit". The Sanitizer goes through the sites
   * that have data in Gecko, which says nothing about those in Blink, so our
   * marked line there calls this first. Excepted sites keep their cookies, but
   * not their other storage: its files aren't per site.
   */
  clearOnExit() {
    let run = this.#last.then(async () => {
      if (await IOUtils.exists(this.#root)) {
        let kinds = [COOKIES_EXCEPT, "storage"];
        // With Blink tabs open, this is the retry after a crash. It is
        // finished when they are gone.
        this.#nothingLeft = await this.#clearFiles(
          kinds,
          await this.#contexts()
        );
      }
    });
    this.#last = run.catch(console.error);
    return this.#last;
  }

  // -------------------------------------------------------

  #hasExtensions() {
    let dir = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
    dir.initWithPath(PathUtils.join(this.#root, EXTENSION_POLICY));
    return dir.exists();
  }

  /** Joins the kinds one ClearDataService call asks for into one job. */
  #request(kind, scope) {
    let key = JSON.stringify(scope);
    let batch = this.#batches.get(key);
    if (!batch) {
      batch = { kinds: new Set() };
      this.#batches.set(key, batch);
      batch.promise = Promise.resolve().then(async () => {
        // One turn later all the kinds have been added.
        await new Promise(r => Services.tm.dispatchToMainThread(r));
        this.#batches.delete(key);
        let run = this.#last.then(() => this.#clear([...batch.kinds], scope));
        this.#last = run.catch(() => {});
        return run;
      });
    }
    batch.kinds.add(kind);
    return batch.promise;
  }

  /** Container ids that have data on disk. */
  async #contexts() {
    let names = (await IOUtils.getChildren(this.#root)).map(p =>
      PathUtils.filename(p)
    );
    let ids = names
      .map(name => /^ctx-(\d+)$/.exec(name)?.[1])
      .filter(Boolean)
      .map(Number);
    return [...new Set([0, ...ids])];
  }

  async #clear(kinds, { site, from, context }) {
    let manager = lazy.gZenEngineManager;
    let all = !site && !from;
    let contexts =
      context === undefined ? await this.#contexts() : [Number(context) || 0];

    // Files of storage can hold sites and extensions; the host can tell them
    // apart.
    let viaHost =
      all &&
      kinds.includes("storage") &&
      this.#hasExtensions() &&
      !Services.startup.shuttingDown;
    if (viaHost) {
      let others = kinds.filter(kind => kind !== "storage");
      if (await this.#clearFiles(others, contexts)) {
        kinds = ["storage"];
      }
    } else if (all) {
      if (await this.#clearFiles(kinds, contexts)) {
        return;
      }
    } else if (kinds.includes("history")) {
      // Zen never shows Chromium's own list of pages, so all of it may go.
      this.#addPending(["history"], contexts);
      this.#finishAtQuit();
    }

    let started = !manager.isInitialized("blink");
    let leftovers = false;
    try {
      if (started) {
        await lazy.gZenEnginePrivacy.listsKnown();
        lazy.gZenEnginePrivacy.setOffline(!!lazy.gZenEnginePrivacy.blockReason());
      }
      manager.startHost("blink");
      for (let id of contexts) {
        let result = await lazy.gZenEnginePrivacy.clearInHost(
          [
            `context=${id}`,
            `kinds=${kinds.join(",")}`,
            `site=${site ?? ""}`,
            `from=${from ?? 0}`,
          ].join("\n")
        );
        if (!result) {
          throw new Error(`The Blink host couldn't clear container ${id}`);
        }
        leftovers ||= result !== DONE;
      }
    } finally {
      // Starting the host stopped its idle timer, if it was running.
      if (!manager.liveViewCount("blink")) {
        await this.#stopHost();
        this.applyPending();
      }
    }
    if (viaHost && leftovers) {
      await this.#clearFiles(["storage"], contexts);
    } else if (all) {
      // What the host cleared needs no file deletion, so data stored from now
      // on may stay. Only storage and history can be left over.
      this.#removePending(
        kinds.filter(k => k !== "history" && !(leftovers && k === "storage")),
        contexts
      );
    }
  }

  /** @returns {Promise<boolean>} false if it has to wait for Blink tabs */
  async #clearFiles(kinds, contexts) {
    this.#addPending(kinds, contexts);
    if (
      Services.startup.shuttingDown ||
      !lazy.gZenEngineManager.liveViewCount("blink")
    ) {
      await this.#stopHost();
      this.applyPending();
      return true;
    }
    this.#finishAtQuit();
    return false;
  }

  #quitBlocker = false;
  /** Leftovers of a clear with open Blink tabs don't outlive the session. */
  #finishAtQuit() {
    if (!this.#quitBlocker) {
      this.#quitBlocker = true;
      lazy.AsyncShutdown.profileBeforeChange.addBlocker(
        "ZenEngineData: delete cleared Blink data",
        () => this.finishPending(lazy.gZenEngineManager.shutdown("blink"))
      );
    }
  }

  /** The last host that was told to stop. It may still be there. */
  #stoppingPid = 0;

  /** The host with this pid is stopping: delete the leftovers after it. */
  async finishPending(pid) {
    this.#stoppingPid = pid || this.#stoppingPid;
    this.#nothingLeft = false;
    if (!this.#pendingFile.exists()) {
      return;
    }
    await this.#gone(this.#stoppingPid);
    if (!lazy.gZenEngineManager.isInitialized("blink")) {
      this.applyPending();
    }
  }

  /** Two hosts can't share the profile: resolves once the last one is gone. */
  hostGone() {
    return this.#gone(this.#stoppingPid);
  }

  async #stopHost() {
    // It may have been told to stop just before.
    await this.#gone(
      lazy.gZenEngineManager.shutdown("blink") || this.#stoppingPid
    );
  }

  async #gone(pid) {
    // It may still write until it is gone (it is killed after 2 s).
    for (let i = 0; pid && i < 60; i++) {
      if (!(await IOUtils.exists(`/proc/${pid}`))) {
        return;
      }
      await new Promise(r => lazy.setTimeout(r, 50));
    }
  }

  // Clearing by deleting files, while no host runs
  // ----------------------------------------------

  get #pendingFile() {
    let file = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
    file.initWithPath(PathUtils.join(this.#root, PENDING_FILE));
    return file;
  }

  #readPending() {
    let file = this.#pendingFile;
    if (!file.exists()) {
      return {};
    }
    try {
      return JSON.parse(Cu.readUTF8File(file));
    } catch (e) {
      console.error(e);
      return {};
    }
  }

  #writePending(pending) {
    let file = this.#pendingFile;
    if (!Object.keys(pending).length) {
      if (file.exists()) {
        file.remove(false);
      }
      return;
    }
    this.#writeFile(file, JSON.stringify(pending));
  }

  #writeFile(file, text) {
    let out = Cc["@mozilla.org/network/file-output-stream;1"].createInstance(
      Ci.nsIFileOutputStream
    );
    out.init(file, -1, 0o600, 0);
    text = unescape(encodeURIComponent(text)); // write() takes bytes
    out.write(text, text.length);
    out.close();
  }

  #addPending(kinds, contexts) {
    let pending = this.#readPending();
    for (let id of contexts) {
      pending[id] = [...new Set([...(pending[id] || []), ...kinds])];
    }
    this.#writePending(pending);
  }

  #removePending(kinds, contexts) {
    let pending = this.#readPending();
    for (let id of contexts) {
      pending[id] = (pending[id] || []).filter(k => !kinds.includes(k));
      if (!pending[id].length) {
        delete pending[id];
      }
    }
    this.#writePending(pending);
  }

  /**
   * Deletes the files of cleared data. Only while no host runs; called before
   * one starts, too. Synchronous, and almost always a single exists() check.
   */
  applyPending() {
    let pending = this.#readPending();
    let dir = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
    let keepsExtensions = this.#hasExtensions();
    let complete = true;
    let remove = file => {
      try {
        file.remove(true);
      } catch (e) {
        console.error(`Couldn't delete ${file.path}`, e);
        complete = false;
      }
    };
    for (let [id, kinds] of Object.entries(pending)) {
      let excepted = null;
      if (kinds.includes(COOKIES_EXCEPT) && !kinds.includes("cookies")) {
        excepted = exceptedFromClearing();
        kinds = excepted ? kinds : [...kinds, "cookies"];
      }
      // Chromium keeps the default container's data in "Default".
      let names = [`ctx-${id}`, ...(id === "0" ? ["Default"] : [])];
      if (kinds.includes("history")) {
        // Not per container: page URLs in a database of their own.
        names.push("segmentation_platform");
      }
      for (let name of names) {
        dir.initWithPath(PathUtils.join(this.#root, name));
        if (!dir.exists()) {
          continue;
        }
        if (excepted) {
          for (let path of ["Cookies", "Network/Cookies"]) {
            let file = dir.clone();
            file.appendRelativePath(path);
            if (file.exists() && !this.#deleteCookies(file, excepted)) {
              remove(file);
            }
          }
        }
        for (let entry of [...dir.directoryEntries]) {
          if (keepsExtensions && this.#removeOthers(kinds, entry, remove)) {
            continue;
          }
          if (
            name === "segmentation_platform" ||
            (excepted && OTHER_COOKIES.test(entry.leafName)) ||
            kinds.some(kind => matches(kind, entry.leafName))
          ) {
            remove(entry);
          }
        }
      }
    }
    if (complete) {
      this.#writePending({});
    }
  }

  /**
   * Deletes the sites' part of a file or folder that extensions use too. (They
   * share the databases behind localStorage and CacheStorage with the sites, so
   * there they lose theirs.)
   *
   * @returns {boolean} false if it isn't one of those
   */
  #removeOthers(kinds, entry, remove) {
    if (kinds.includes("storage") && entry.leafName === "IndexedDB") {
      for (let db of [...entry.directoryEntries]) {
        if (!db.leafName.startsWith("chrome-extension_")) {
          remove(db);
        }
      }
      return true;
    }
    if (kinds.includes("history") && entry.leafName === "Preferences") {
      // It says which extensions are installed, and also has site settings.
      try {
        let { extensions } = JSON.parse(Cu.readUTF8File(entry));
        this.#writeFile(entry, JSON.stringify({ extensions }));
        return true;
      } catch (e) {
        console.error(e);
      }
    }
    return false;
  }

  /**
   * Deletes cookies from Chromium's database, except those of some hosts.
   *
   * @param {nsIFile} file
   * @param {(host: string) => boolean} keep
   * @returns {boolean} false if the file couldn't be read
   */
  #deleteCookies(file, keep) {
    let db;
    try {
      db = Services.storage.openUnsharedDatabase(file);
      db.executeSimpleSQL("PRAGMA secure_delete = ON");
      let hosts = [];
      let select = db.createStatement("SELECT DISTINCT host_key FROM cookies");
      while (select.executeStep()) {
        hosts.push(select.getUTF8String(0));
      }
      select.finalize();
      let remove = db.createStatement(
        "DELETE FROM cookies WHERE host_key = :host"
      );
      for (let host of hosts) {
        if (!keep(host.replace(/^\./, ""))) {
          remove.params.host = host;
          remove.execute();
        }
      }
      remove.finalize();
      // A cookie stored inside another site isn't covered by the exception.
      db.executeSimpleSQL("DELETE FROM cookies WHERE top_frame_site_key != ''");
      return true;
    } catch (e) {
      console.error(`Couldn't clear cookies in ${file.path}`, e);
      return false;
    } finally {
      try {
        db?.close();
      } catch (e) {
        console.error(e);
      }
    }
  }
}

export const gZenEngineData = new nsZenEngineData();
