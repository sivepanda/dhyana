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

// DHANYA_CLEAR_*
const DONE = 1;

// Files and folders in a Chromium profile, by kind. "history" is everything
// else, except what the user made or installed.
const FILES = {
  cookies: /^(Cookies|Network|Extension Cookies|Trust Tokens)/,
  storage:
    /^(Local Storage|Session Storage|IndexedDB|Service Worker|File System|WebStorage|SharedStorage|Shared Dictionary|shared_proto_db|blob_storage|databases|Storage|QuotaManager|InterestGroups|PrivateAggregation)/,
  cache: /^(Cache|Code Cache|GPUCache|Dawn\w*Cache|Media Cache)/,
};
const KEEP =
  /^(Custom Dictionary|Extensions|Extension (State|Rules|Scripts)|Local Extension Settings|Sync Extension Settings|Managed Extension Settings)/;

function matches(kind, name) {
  if (kind === "history") {
    return !KEEP.test(name) && !Object.values(FILES).some(re => re.test(name));
  }
  return FILES[kind]?.test(name) ?? false;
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

  /** Gecko's own cleanup of trackers doesn't start Chromium. */
  #worthwhile(isUserRequest) {
    return isUserRequest || lazy.gZenEngineManager.isInitialized("blink");
  }

  // -------------------------------------------------------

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

    if (all) {
      this.#addPending(kinds, contexts);
      let quitting = Services.startup.shuttingDown;
      if (quitting || !manager.liveViewCount("blink")) {
        await this.#stopHost();
        this.applyPending();
        return;
      }
      this.#finishAtQuit();
    } else if (kinds.includes("history")) {
      // Zen never shows Chromium's own list of pages, so all of it may go.
      this.#addPending(["history"], contexts);
      this.#finishAtQuit();
    }

    let started = !manager.isInitialized("blink");
    let leftovers = false;
    try {
      if (started) {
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
    if (all) {
      // What the host cleared needs no file deletion, so data stored from now
      // on may stay. Only storage and history can be left over.
      this.#removePending(
        kinds.filter(k => k !== "history" && !(leftovers && k === "storage")),
        contexts
      );
    }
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
    await this.#gone(lazy.gZenEngineManager.shutdown("blink"));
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
    let out = Cc["@mozilla.org/network/file-output-stream;1"].createInstance(
      Ci.nsIFileOutputStream
    );
    out.init(file, -1, 0o600, 0);
    let text = JSON.stringify(pending);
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
        for (let entry of [...dir.directoryEntries]) {
          if (
            name === "segmentation_platform" ||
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
}

export const gZenEngineData = new nsZenEngineData();
