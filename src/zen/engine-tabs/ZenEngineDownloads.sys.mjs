/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Downloads of engine tabs. The engine transfers the file (it has the
 * cookies); Firefox's download list, panel, prefs and safety check do the
 * rest. Each one is an ordinary Download whose saver talks to the engine:
 *
 *   start, retry  execute()     downloadAccept, downloadResume or a new
 *                               downloadUrl if the engine has forgotten it
 *   pause         cancel()      downloadPause (Download pauses by canceling
 *                               and keeping the partial data)
 *   cancel        removeData()  downloadCancel
 *
 * The engine writes to "<target>.part". The saver then checks the file and
 * moves it, as DownloadCopySaver does. Unfinished downloads aren't kept over
 * a restart, since only the running engine can resume them.
 */

import {
  DownloadCopySaver,
  DownloadError,
} from "resource://gre/modules/DownloadCore.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  BrowserWindowTracker: "resource:///modules/BrowserWindowTracker.sys.mjs",
  DownloadLastDir: "resource://gre/modules/DownloadLastDir.sys.mjs",
  DownloadPaths: "resource://gre/modules/DownloadPaths.sys.mjs",
  Downloads: "resource://gre/modules/Downloads.sys.mjs",
  FileUtils: "resource://gre/modules/FileUtils.sys.mjs",
  clearTimeout: "resource://gre/modules/Timer.sys.mjs",
  gZenEngineManager:
    "resource:///modules/zen/enginetabs/ZenEngineManager.sys.mjs",
  gZenEngineUI: "resource:///modules/zen/enginetabs/ZenEngineUI.sys.mjs",
  setTimeout: "resource://gre/modules/Timer.sys.mjs",
});

const ReferrerInfo = Components.Constructor(
  "@mozilla.org/referrer-info;1",
  "nsIReferrerInfo",
  "init"
);

const ENGINE = "blink";
const USE_DOWNLOAD_DIR_PREF = "browser.download.useDownloadDir";
// How long to wait for the engine to start a download again, or to let go of
// a canceled one's file.
const RESTART_TIMEOUT_MS = 30000;
const CANCEL_TIMEOUT_MS = 2000;

class EngineDownloadSaver extends DownloadCopySaver {
  /** The engine's id, 0 once the engine has forgotten the download. */
  engineId = 0;
  accepted = false;
  /** The engine browser's data context, to start it again. */
  context = null;
  _run = null;
  _ended = null;
  _addedToHistory = false;

  async execute(setProgressBytes, setProperties) {
    let { path, partFilePath } = this.download.target;
    let run = (this._run = Promise.withResolvers());
    run.promise.catch(() => {});
    this._setProgressBytes = setProgressBytes;
    lazy.gZenEngineManager.holdEngine(ENGINE);
    try {
      // Keeps the name taken, as DownloadCopySaver does.
      try {
        await IOUtils.writeUTF8(path, "", { mode: "appendOrCreate" });
      } catch (e) {
        throw new DownloadError({
          message: e.message,
          becauseTargetFailed: true,
        });
      }
      if (!this._addedToHistory && /^https?:/.test(this.download.source.url)) {
        this._addedToHistory = true;
        this.addToHistory();
      }
      if (this._run !== run) {
        await run.promise; // canceled meanwhile
      }
      if (this.engineId && this.accepted) {
        this._send("downloadResume");
      } else {
        if (!this.engineId) {
          await gZenEngineDownloads.startAgain(this);
        }
        this.accepted = true;
        this._send("downloadAccept", { path: partFilePath });
      }
      await run.promise;
    } finally {
      if (this._run === run) {
        this._run = null;
      }
      lazy.gZenEngineManager.releaseView(ENGINE);
    }
    // Firefox's download protection (nsIApplicationReputationService) works on
    // the hash. It has the file until then only as ".part", and a blocked one
    // stays that way. Redirects on the way to the file aren't known here.
    let hex = await IOUtils.computeHexDigest(partFilePath, "sha256");
    this._sha256Hash = String.fromCharCode(...Uint8Array.fromHex(hex));
    this._signatureInfo = [];
    this._redirects = null;
    await this._checkReputationAndMove(setProperties);
  }

  _send(type, body = {}) {
    if (
      !lazy.gZenEngineUI.sendToHost(type, { ...body, downloadId: this.engineId })
    ) {
      this.ended("gone", {});
    }
  }

  /** A state from the engine. */
  update({ state, received, total, reason }) {
    let running = state === "active" || state === "paused";
    if (running || state === "complete") {
      // The safety check wants the final size, too.
      this._setProgressBytes?.(received, total > 0 ? total : -1, true);
    }
    if (running) {
      return;
    }
    this.ended(state, { reason });
  }

  ended(state, { reason = 0 }) {
    if (state !== "interrupted") {
      gZenEngineDownloads.forget(this);
      this.accepted = false;
      this._ended?.resolve();
    }
    let run = this._run;
    if (!run) {
      return;
    }
    if (state === "complete") {
      run.resolve();
      return;
    }
    // Reasons below 20 are about the file (cef_download_interrupt_reason_t).
    let fileFailed = state === "interrupted" && reason > 0 && reason < 20;
    if (state !== "interrupted") {
      this.download.hasPartialData = false;
    }
    run.reject(
      new DownloadError({
        message: `The engine stopped the download (${state} ${reason})`,
        becauseTargetFailed: fileFailed,
        becauseSourceFailed: !fileFailed,
      })
    );
  }

  cancel() {
    let run = this._run;
    this._run = null;
    if (this.engineId && this.accepted) {
      this._send("downloadPause");
    }
    run?.reject(new DownloadError({ message: "Canceled" }));
  }

  async removeData(canRemoveFinalTarget) {
    if (this.engineId) {
      // The engine deletes the partial file; wait, or it might delete the one
      // of a new attempt.
      this._ended = Promise.withResolvers();
      let timer = lazy.setTimeout(this._ended.resolve, CANCEL_TIMEOUT_MS);
      this._send("downloadCancel");
      await this._ended.promise;
      lazy.clearTimeout(timer);
      this._ended = null;
      gZenEngineDownloads.forget(this);
      this.accepted = false;
    }
    await super.removeData(canRemoveFinalTarget);
  }

  // DownloadStore skips downloads without a saver. A new session couldn't
  // resume one, but it can still unblock or delete a file that was blocked.
  toSerializable() {
    let { succeeded, hasBlockedData } = this.download;
    return succeeded || hasBlockedData ? "copy" : null;
  }
}

export const gZenEngineDownloads = {
  /** engine id -> EngineDownloadSaver */
  _savers: new Map(),
  /** token -> {resolve, reject}, for startAgain */
  _tokens: new Map(),
  _nextToken: 1,

  async downloadStart(browser, message) {
    let { downloadId, token } = message;
    let waiting = this._tokens.get(token);
    if (waiting) {
      this._tokens.delete(token);
      waiting.resolve(downloadId);
      return;
    }
    let refuse = () =>
      lazy.gZenEngineUI.sendToHost("downloadCancel", { downloadId });
    try {
      let win =
        browser?.documentGlobal ||
        lazy.BrowserWindowTracker.getTopWindow({ private: message.isPrivate });
      let file = await this._chooseFile(win, message);
      this._closeBlankTab(browser, message);
      if (!file) {
        refuse();
        return;
      }
      await this._add(file, message);
    } catch (e) {
      console.error("ZenEngineDownloads", e);
      refuse();
    }
  },

  async _add(file, { downloadId, url, pageUrl, mimeType, ...message }) {
    let { isPrivate, userContextId } = message;
    let source = { url, isPrivate, userContextId };
    if (/^https?:/.test(pageUrl)) {
      source.referrerInfo = new ReferrerInfo(
        Ci.nsIReferrerInfo.NO_REFERRER_WHEN_DOWNGRADE,
        true,
        Services.io.newURI(pageUrl)
      );
    }
    let download = await lazy.Downloads.createDownload({
      source,
      target: { path: file.path, partFilePath: `${file.path}.part` },
      contentType: mimeType,
    });
    let saver = new EngineDownloadSaver();
    saver.download = download;
    saver.engineId = downloadId;
    saver.context = { isPrivate, userContextId };
    download.saver = saver;
    // What makes canceling a pause.
    download.tryToKeepPartialData = true;
    this._savers.set(downloadId, saver);
    let list = await lazy.Downloads.getList(
      isPrivate ? lazy.Downloads.PRIVATE : lazy.Downloads.PUBLIC
    );
    await list.add(download);
    // Failures show in the panel.
    download.start().catch(() => {});
  },

  /** @returns {Promise<nsIFile|null>} null if the user canceled */
  async _chooseFile(win, { url, name, mimeType }) {
    let fileName = Cc["@mozilla.org/mime;1"]
      .getService(Ci.nsIMIMEService)
      .validateFileNameForSaving(
        name || "",
        mimeType || "application/octet-stream",
        mimeType
          ? Ci.nsIMIMEService.VALIDATE_DEFAULT
          : Ci.nsIMIMEService.VALIDATE_GUESS_FROM_EXTENSION
      );
    let dir = new lazy.FileUtils.File(
      await lazy.Downloads.getPreferredDownloadsDirectory()
    );
    if (Services.prefs.getBoolPref(USE_DOWNLOAD_DIR_PREF, true)) {
      let file = dir.clone();
      file.append(fileName);
      try {
        // Creates an empty file, which keeps the name.
        return lazy.DownloadPaths.createNiceUniqueFile(file);
      } catch {
        // Not writable: ask, as Firefox does.
      }
    }
    if (!win) {
      return null;
    }
    let uri = Services.io.newURI(url);
    let lastDir = new lazy.DownloadLastDir(win);
    let picker = Cc["@mozilla.org/filepicker;1"].createInstance(
      Ci.nsIFilePicker
    );
    picker.init(
      win.browsingContext,
      Services.strings
        .createBundle(
          "chrome://mozapps/locale/downloads/unknownContentType.properties"
        )
        .GetStringFromName("saveDialogTitle"),
      Ci.nsIFilePicker.modeSave
    );
    picker.defaultString = fileName;
    let extension = fileName.match(/\.([^.]+)$/)?.[1];
    if (extension) {
      picker.defaultExtension = extension;
      picker.appendFilter(`*.${extension}`, `*.${extension}`);
    }
    picker.appendFilters(Ci.nsIFilePicker.filterAll);
    let last = await lastDir.getFileAsync(uri);
    picker.displayDirectory = last?.exists() ? last : dir;
    let result = await new Promise(resolve => picker.open(resolve));
    if (result === Ci.nsIFilePicker.returnCancel || !picker.file) {
      return null;
    }
    lastDir.setFile(uri, picker.file.parent);
    return picker.file;
  },

  /** A tab that a link opened only for the download has nothing to show. */
  _closeBlankTab(browser, { blank }) {
    let gBrowser = browser?.documentGlobal?.gBrowser;
    let tab = gBrowser?.getTabForBrowser(browser);
    if (blank && tab?.openerTab && gBrowser.tabs.length > 1) {
      gBrowser.removeTab(tab, { animate: false });
    }
  },

  downloadState(_browser, message) {
    this._savers.get(message.downloadId)?.update(message);
  },

  forget(saver) {
    this._savers.delete(saver.engineId);
    saver.engineId = 0;
  },

  /**
   * Downloads the file again, from a tab with the same cookies.
   */
  async startAgain(saver) {
    let { isPrivate, userContextId } = saver.context;
    let browser;
    for (let win of lazy.BrowserWindowTracker.orderedWindows) {
      browser ||= win.gBrowser.browsers.find(
        b =>
          b.uiSupported &&
          b.isPrivate === isPrivate &&
          b.userContextId === userContextId
      );
    }
    let failed = message =>
      new DownloadError({ message, becauseSourceFailed: true });
    if (!browser) {
      throw failed("No tab of the engine is open");
    }
    let token = this._nextToken++;
    let waiting = Promise.withResolvers();
    this._tokens.set(token, waiting);
    let timer = lazy.setTimeout(
      () => waiting.reject(failed("The engine didn't start the download")),
      RESTART_TIMEOUT_MS
    );
    browser.sendUIMessage("downloadUrl", {
      url: saver.download.source.url,
      token,
    });
    try {
      saver.engineId = await waiting.promise;
      this._savers.set(saver.engineId, saver);
    } finally {
      this._tokens.delete(token);
      lazy.clearTimeout(timer);
    }
  },

  /** The engine process ended. */
  hostGone() {
    for (let saver of [...this._savers.values()]) {
      saver.ended("gone", {});
    }
  },
};
