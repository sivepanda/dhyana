/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Printing and saving pages of engine tabs.
 *
 * The engine writes the page as a PDF into the profile. Firefox's PDF viewer
 * opens that file in a hidden browser, and Firefox's print preview (or the
 * system dialog, or silent printing: its prefs decide) prints the viewer. The
 * file is deleted as soon as the viewer has read it.
 */

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  DownloadPaths: "resource://gre/modules/DownloadPaths.sys.mjs",
  Downloads: "resource://gre/modules/Downloads.sys.mjs",
  DownloadLastDir: "resource://gre/modules/DownloadLastDir.sys.mjs",
  E10SUtils: "resource://gre/modules/E10SUtils.sys.mjs",
});

const ACTOR = "ZenEnginePrint";
// The print job can still draw pages from the viewer after its dialog closed.
const KEEP_VIEWER_MS = 60_000;

let actorRegistered = false;
let lastSaveId = 0;

export const gZenEnginePrint = {
  /** saveId -> {browser, resolve} */
  _saves: new Map(),
  /** browsers being printed */
  _printing: new WeakSet(),

  printRequest(browser) {
    let win = browser.documentGlobal;
    if (
      win.gBrowser.selectedBrowser === browser &&
      Services.prefs.getBoolPref("print.enabled", true)
    ) {
      return this.print(browser);
    }
    return undefined;
  },

  pageSaved(_browser, { saveId, ok }) {
    this._saves.get(saveId)?.resolve(ok);
    this._saves.delete(saveId);
  },

  viewGone(browser) {
    for (let [id, save] of this._saves) {
      if (save.browser === browser) {
        save.resolve(false);
        this._saves.delete(id);
      }
    }
  },

  /** Has the engine write the page to path; false if it failed. */
  _write(browser, path, format, options = {}) {
    let { promise, resolve } = Promise.withResolvers();
    let saveId = ++lastSaveId;
    this._saves.set(saveId, { browser, resolve });
    if (!browser.sendUIMessage("savePage", { saveId, path, format, ...options })) {
      this.pageSaved(browser, { saveId, ok: false });
    }
    return promise;
  },

  /**
   * A picture of the whole page, also of what is scrolled out of view.
   *
   * @returns {Promise<Blob|null>} A PNG, or null if the engine made none.
   */
  async fullPagePicture(browser) {
    let dir = PathUtils.join(PathUtils.profileDir, "engines", "blink-print");
    await IOUtils.makeDirectory(dir, { permissions: 0o700 });
    let path = await IOUtils.createUniqueFile(dir, "page.png", 0o600);
    try {
      if (!(await this._write(browser, path, "png"))) {
        return null;
      }
      return new Blob([await IOUtils.read(path)], { type: "image/png" });
    } finally {
      await IOUtils.remove(path, { ignoreAbsent: true });
    }
  },

  async _writePDF(browser, path) {
    let options = this._pdfOptions(browser.documentGlobal);
    // After window.print(), Chromium takes a moment to give up on its own job.
    for (let i = 0; i < 5; i++) {
      if (await this._write(browser, path, "pdf", options)) {
        return true;
      }
      await new Promise(resolve =>
        browser.documentGlobal.setTimeout(resolve, 200)
      );
    }
    return false;
  },

  _pdfOptions(win) {
    try {
      let settings = win.PrintUtils.getPrintSettings();
      let perInch =
        settings.paperSizeUnit === Ci.nsIPrintSettings.kPaperSizeMillimeters
          ? 25.4
          : 1;
      return {
        background: settings.printBGColors,
        paperWidth: settings.paperWidth / perInch,
        paperHeight: settings.paperHeight / perInch,
      };
    } catch (e) {
      console.warn("ZenEnginePrint: no print settings", e);
      return {};
    }
  },

  // Printing
  // --------

  async print(browser) {
    if (this._printing.has(browser)) {
      return;
    }
    this._printing.add(browser);
    let path;
    try {
      let dir = PathUtils.join(PathUtils.profileDir, "engines", "blink-print");
      await IOUtils.makeDirectory(dir, { permissions: 0o700 });
      path = await IOUtils.createUniqueFile(dir, "page.pdf", 0o600);
      if (!(await this._writePDF(browser, path))) {
        throw new Error("the engine made no PDF");
      }
      if (browser.mDestroyed) {
        return;
      }
      await this._printFile(browser, path);
    } finally {
      this._printing.delete(browser);
      if (path) {
        await IOUtils.remove(path, { ignoreAbsent: true });
      }
    }
  },

  async _printFile(browser, path) {
    let win = browser.documentGlobal;
    let viewer = this._createViewer(win, browser.isPrivate);
    try {
      let loaded = new Promise(resolve => {
        let listener = {
          QueryInterface: ChromeUtils.generateQI([
            "nsIWebProgressListener",
            "nsISupportsWeakReference",
          ]),
          onStateChange(progress, _request, flags) {
            if (
              progress.isTopLevel &&
              flags & Ci.nsIWebProgressListener.STATE_STOP &&
              flags & Ci.nsIWebProgressListener.STATE_IS_WINDOW &&
              viewer.currentURI.schemeIs("file")
            ) {
              viewer.removeProgressListener(listener);
              resolve();
            }
          },
        };
        // The browser only keeps a weak reference.
        viewer.zenEngineListener = listener;
        viewer.addProgressListener(
          listener,
          Ci.nsIWebProgress.NOTIFY_STATE_WINDOW
        );
      });
      viewer.loadURI(Services.io.newFileURI(await IOUtils.getFile(path)), {
        triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
      });
      await loaded;
      let ready = await viewer.browsingContext.currentWindowGlobal
        .getActor(ACTOR)
        .sendQuery("ZenEnginePrint:Ready");
      if (!ready) {
        throw new Error("the PDF viewer didn't open the page");
      }
      // The dialog belongs to the engine tab, not to the hidden viewer.
      let { PrintUtils } = win;
      if (!PrintUtils.zenEngineTabDialogBox) {
        PrintUtils.zenEngineTabDialogBox = PrintUtils.getTabDialogBox;
        PrintUtils.getTabDialogBox = source =>
          PrintUtils.zenEngineTabDialogBox(source.zenEngineTab ?? source);
      }
      viewer.zenEngineTab = browser;
      PrintUtils.startPrintWindow(viewer.browsingContext);
    } catch (e) {
      viewer.remove();
      throw e;
    }
    this._removeWhenDone(browser, viewer);
  },

  _createViewer(win, isPrivate) {
    if (!actorRegistered) {
      actorRegistered = true;
      ChromeUtils.registerWindowActor(ACTOR, {
        child: {
          esModuleURI:
            "resource:///modules/zen/enginetabs/ZenEnginePrintChild.sys.mjs",
        },
        messageManagerGroups: ["zen-engine-print"],
        remoteTypes: ["file"],
        // It has no parent side: a file process can't send it anything.
        safeForUntrustedWebProcess: true,
      });
    }
    let viewer = win.document.createXULElement("browser");
    viewer.className = "zen-engine-print-viewer";
    for (let [name, value] of Object.entries({
      type: "content",
      remote: "true",
      remoteType: lazy.E10SUtils.FILE_REMOTE_TYPE,
      maychangeremoteness: "true",
      messagemanagergroup: "zen-engine-print",
      disableglobalhistory: "true",
      disablehistory: "true",
      manualactiveness: "true",
    })) {
      viewer.setAttribute(name, value);
    }
    void isPrivate; // follows the window
    // Laid out, so the viewer works, but out of sight.
    viewer.style.cssText =
      "position: fixed; left: -10000px; top: 0; width: 800px; height: 600px; visibility: hidden;";
    win.document.documentElement.append(viewer);
    viewer.docShellIsActive = true;
    return viewer;
  },

  _removeWhenDone(browser, viewer) {
    let win = browser.documentGlobal;
    let idleSince = null;
    let timer = win.setInterval(() => {
      let open = false;
      try {
        open = !!win.PrintUtils.getPreviewBrowser(viewer);
      } catch (e) {}
      if (open) {
        idleSince = null;
        return;
      }
      idleSince ??= ChromeUtils.now();
      if (ChromeUtils.now() - idleSince > KEEP_VIEWER_MS) {
        win.clearInterval(timer);
        viewer.remove();
      }
    }, 2000);
  },

  // Saving
  // ------

  /** Save page: as HTML (the source) or as a PDF. */
  async save(browser) {
    let win = browser.documentGlobal;
    let picker = Cc["@mozilla.org/filepicker;1"].createInstance(
      Ci.nsIFilePicker
    );
    let strings = Services.strings.createBundle(
      "chrome://global/locale/contentAreaCommands.properties"
    );
    picker.init(
      win.browsingContext,
      strings.GetStringFromName("SaveLinkTitle"),
      Ci.nsIFilePicker.modeSave
    );
    let uri = browser.currentURI;
    let name =
      browser.contentTitle || (uri.asciiHost ? uri.displayHost : "page");
    picker.defaultString = lazy.DownloadPaths.sanitize(name) + ".html";
    picker.defaultExtension = "html";
    picker.appendFilter(
      strings.GetStringFromName("WebPageHTMLOnlyFilter"),
      "*.html; *.htm"
    );
    picker.appendFilter("PDF", "*.pdf");
    let lastDir = new lazy.DownloadLastDir(win);
    let dir = await lastDir.getFileAsync(uri);
    if (dir?.exists()) {
      picker.displayDirectory = dir;
    }
    let result = await new Promise(resolve => picker.open(resolve));
    if (result === Ci.nsIFilePicker.returnCancel) {
      return;
    }
    let { path } = picker.file;
    // The chosen type counts, unless the name says otherwise.
    let pdf = /\.pdf$/i.test(path);
    if (!pdf && picker.filterIndex === 1) {
      path = path.replace(/\.html?$/i, "") + ".pdf";
      pdf = true;
    }
    lastDir.setFile(uri, picker.file.parent);
    let ok = pdf
      ? await this._writePDF(browser, path)
      : await this._write(browser, path, "html");
    await this._addToDownloads(browser, uri, path, ok);
  },

  /** So the user sees that it is done, and where. */
  async _addToDownloads(browser, uri, path, ok) {
    let { isPrivate } = browser;
    let download = await lazy.Downloads.createDownload({
      source: { url: uri.spec, isPrivate },
      target: path,
    });
    download.startTime = new Date();
    download.stopped = true;
    if (ok) {
      download.succeeded = true;
      download.hasProgress = true;
      download.progress = 100;
      await download.target.refresh();
      download.currentBytes = download.totalBytes = download.target.size;
    } else {
      download.error = new lazy.Downloads.Error({
        result: Cr.NS_ERROR_FAILURE,
        becauseTargetFailed: true,
      });
    }
    let list = await lazy.Downloads.getList(
      isPrivate ? lazy.Downloads.PRIVATE : lazy.Downloads.PUBLIC
    );
    await list.add(download);
  },
};
