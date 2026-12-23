/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * <input type=file>, showOpenFilePicker() and showSaveFilePicker() of engine
 * tabs, with the system's file picker (nsIFilePicker), as for Gecko tabs.
 */

import { XPCOMUtils } from "resource://gre/modules/XPCOMUtils.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  DownloadPaths: "resource://gre/modules/DownloadPaths.sys.mjs",
  gZenEngineDialogs:
    "resource:///modules/zen/enginetabs/ZenEngineDialogs.sys.mjs",
  gZenEngineUI: "resource:///modules/zen/enginetabs/ZenEngineUI.sys.mjs",
});
ChromeUtils.defineLazyGetter(lazy, "domStrings", () =>
  Services.strings.createBundle("chrome://global/locale/dom/dom.properties")
);
ChromeUtils.defineLazyGetter(lazy, "formStrings", () =>
  Services.strings.createBundle(
    "chrome://global/locale/layout/HtmlForm.properties"
  )
);

XPCOMUtils.defineLazyServiceGetter(
  lazy,
  "contentPrefs",
  "@mozilla.org/content-pref/service;1",
  Ci.nsIContentPrefService2
);

const LocalFile = Components.Constructor(
  "@mozilla.org/file/local;1",
  "nsIFile",
  "initWithPath"
);

// The site's last folder, shared with Gecko tabs (HTMLInputElement.cpp).
const LAST_DIR_PREF = "browser.upload.lastDir";

/** "*.a; *.b" for a dictionary entry of the engine's accept list. */
function patterns({ type, extensions }) {
  let list = (extensions || "").split(";").filter(e => /^\.[^*?/;\s]+$/.test(e));
  if (!list.length && /^[^/\s]+\/[^*/\s]+$/.test(type || "")) {
    try {
      let info = Cc["@mozilla.org/mime;1"]
        .getService(Ci.nsIMIMEService)
        .getFromTypeAndExtension(type, "");
      list = Array.from(info.getFileExtensions(), e => `.${e}`);
    } catch {}
  }
  return [...new Set(list)].map(e => `*${e}`).join("; ");
}

export const gZenEngineFilePicker = {
  /** browser -> {id, picker} */
  _open: new WeakMap(),

  async fileDialog(browser, { id, mode, title, name, accept }) {
    let win = browser.documentGlobal;
    // A page in the background can't put a dialog over another one.
    if (win.gBrowser.selectedBrowser !== browser || this._open.has(browser)) {
      lazy.gZenEngineUI.refuse(browser, id);
      return;
    }
    let paths = [];
    this._open.set(browser, { id });
    try {
      paths = await this._pick(browser, win, mode, title, name, accept || []);
      if (mode === "openFolder" && paths.length) {
        let ok = await this._confirmFolder(browser, paths[0], id);
        paths = ok ? paths : [];
      }
    } finally {
      this._open.delete(browser);
    }
    lazy.gZenEngineUI.reply(browser, id, { ok: !!paths.length, paths });
  },

  async _pick(browser, win, mode, title, name, accept) {
    let picker = Cc["@mozilla.org/filepicker;1"].createInstance(
      Ci.nsIFilePicker
    );
    let [pickerMode, titleString] = {
      open: ["modeOpen", "FileUpload"],
      openMultiple: ["modeOpenMultiple", "FileUpload"],
      openFolder: ["modeGetFolder", "DirectoryUpload"],
      save: ["modeSave", null],
    }[mode];
    if (!title) {
      title = titleString
        ? lazy.formStrings.GetStringFromName(titleString)
        : Services.strings
            .createBundle("chrome://global/locale/contentAreaCommands.properties")
            .GetStringFromName("SaveLinkTitle");
    }
    picker.init(win.browsingContext, title, Ci.nsIFilePicker[pickerMode]);
    if (mode !== "openFolder") {
      this._addFilters(picker, accept);
    }
    if (mode === "save" && name) {
      picker.defaultString = lazy.DownloadPaths.sanitize(name);
    }
    let dir = await this._lastDir(browser);
    if (dir) {
      picker.displayDirectory = dir;
    }
    let result = await new Promise(resolve => picker.open(resolve));
    if (result === Ci.nsIFilePicker.returnCancel) {
      return [];
    }
    let files =
      mode === "openMultiple" ? Array.from(picker.files) : [picker.file];
    files = files.map(f => f.QueryInterface(Ci.nsIFile));
    if (files.length) {
      let folder = mode === "openFolder" ? files[0] : files[0].parent;
      this._rememberDir(browser, folder);
    }
    return files.map(f => f.path);
  },

  _addFilters(picker, accept) {
    // In Firefox's order: everything, all accepted types, each type.
    picker.appendFilters(Ci.nsIFilePicker.filterAll);
    let groups = {
      "image/*": "filterImages",
      "audio/*": "filterAudio",
      "video/*": "filterVideo",
    };
    let filters = [];
    for (let entry of accept) {
      let group = entry.extensions ? null : groups[entry.type];
      if (group) {
        filters.push({ mask: Ci.nsIFilePicker[group] });
        continue;
      }
      let filter = patterns(entry);
      if (filter && !filters.some(f => f.filter === filter)) {
        filters.push({ title: entry.description || filter, filter });
      }
    }
    // The picker expands groups itself, so they can't join the combined entry.
    if (filters.length > 1 && filters.every(f => f.filter)) {
      let all = new Set(filters.flatMap(f => f.filter.split("; ")));
      picker.appendFilter(
        lazy.formStrings.GetStringFromName("AllSupportedTypes"),
        [...all].join("; ")
      );
    }
    for (let { mask, title, filter } of filters) {
      if (mask) {
        picker.appendFilters(mask);
      } else {
        picker.appendFilter(title, filter);
      }
    }
    // With a group among several types, show all files rather than hide some.
    if (filters.length === 1 || filters.every(f => f.filter)) {
      picker.filterIndex = filters.length ? 1 : 0;
    }
  },

  async _confirmFolder(browser, path, id) {
    let string = name => lazy.domStrings.GetStringFromName(name);
    let args = await lazy.gZenEngineDialogs.openTabDialog(
      browser,
      {
        promptType: "confirmEx",
        title: string("FolderUploadPrompt.title"),
        useTitle: true,
        text: lazy.domStrings.formatStringFromName(
          "FolderUploadPrompt.message",
          [PathUtils.filename(path)]
        ),
        button0Label: string("FolderUploadPrompt.acceptButtonLabel"),
        button1Label: Services.strings
          .createBundle("chrome://global/locale/commonDialogs.properties")
          .GetStringFromName("Cancel"),
        defaultButtonNum: 1,
      },
      id
    );
    return args.buttonNumClicked === 0;
  },

  _loadContext(browser) {
    return browser.isPrivate
      ? Cu.createPrivateLoadContext()
      : Cu.createLoadContext();
  },

  async _lastDir(browser) {
    let path = await new Promise(resolve => {
      let value = null;
      lazy.contentPrefs.getByDomainAndName(
        browser.currentURI.spec,
        LAST_DIR_PREF,
        this._loadContext(browser),
        {
          handleResult: pref => (value = pref.value),
          handleCompletion: () => resolve(value),
        }
      );
    });
    try {
      let dir = path && new LocalFile(path);
      if (dir?.exists() && dir.isDirectory()) {
        return dir;
      }
    } catch {}
    return null;
  },

  _rememberDir(browser, dir) {
    lazy.contentPrefs.set(
      browser.currentURI.spec,
      LAST_DIR_PREF,
      dir.path,
      this._loadContext(browser)
    );
  },
};
