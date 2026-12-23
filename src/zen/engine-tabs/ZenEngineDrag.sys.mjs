/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Drag and drop with engine tabs. Gecko runs every drag: one that a page
 * starts (dragStart) becomes a Gecko drag, and one that moves over a page is
 * described to the engine, whose answer (dragCursor) is the drop effect.
 */

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  DownloadPaths: "resource://gre/modules/DownloadPaths.sys.mjs",
});

const { DRAGDROP_ACTION_COPY, DRAGDROP_ACTION_LINK, DRAGDROP_ACTION_MOVE } =
  Ci.nsIDragService;

// cef_drag_operations_mask_t
const COPY = 1;
const LINK = 2;
const MOVE = 16;
const EFFECTS = { none: 0, copy: COPY, link: LINK, move: MOVE };

const effectOf = op =>
  Object.keys(EFFECTS).find(name => name !== "none" && EFFECTS[name] & op) ||
  "none";

/** Which operations the drag's source allows. */
function opsOf({ effectAllowed }) {
  if (["uninitialized", "all"].includes(effectAllowed)) {
    return COPY | LINK | MOVE;
  }
  let allowed = effectAllowed.toLowerCase();
  return Object.keys(EFFECTS).reduce(
    (ops, name) => (allowed.includes(name) ? ops | EFFECTS[name] : ops),
    0
  );
}

function dataOf(dataTransfer) {
  let data = {};
  let files = [];
  for (let i = 0; i < dataTransfer.mozItemCount; i++) {
    let file = dataTransfer.mozGetDataAt("application/x-moz-file", i);
    if (file instanceof Ci.nsIFile) {
      files.push(file.path);
    }
  }
  if (files.length) {
    // The page gets the files, not where they are.
    return { files };
  }
  let read = type => dataTransfer.getData(type) || undefined;
  data.text = read("text/plain");
  data.html = read("text/html");
  let [url, title] = (read("text/x-moz-url") || "").split("\n");
  url ||= (read("text/uri-list") || "")
    .split(/\r?\n/)
    .find(line => line && !line.startsWith("#"));
  // Tabs and links with addresses that pages can't open stay out.
  if (url && /^(https?|ftp|mailto|data|blob):/i.test(url)) {
    data.url = url;
    data.title = title || "";
  } else if (url) {
    delete data.text;
    delete data.html;
  }
  return data;
}

export const gZenEngineDrag = {
  /** The running drag that a page started: {id, browser, x, y} */
  _own: null,
  /** browser -> what a drop on the page would do */
  _ops: new WeakMap(),
  _dir: null,

  // Over the page
  // -------------

  /** dragenter, dragover, dragleave, drop, dragend from ZenEngineBrowser. */
  onEvent(browser, event, [x, y]) {
    let { dataTransfer } = event;
    if (dataTransfer.types.includes("application/x-moz-tabbrowser-tab")) {
      return; // Zen's: split view and moving tabs.
    }
    let where = {
      x: Math.round(x),
      y: Math.round(y),
      ops: opsOf(dataTransfer),
      shift: event.shiftKey,
      ctrl: event.ctrlKey,
      alt: event.altKey,
    };
    switch (event.type) {
      case "dragenter":
      case "dragover":
        event.preventDefault();
        event.stopPropagation();
        if (this._ops.has(browser)) {
          if (event.type === "dragover") {
            browser.sendUIMessage("dragOver", where);
          }
        } else {
          this._ops.set(browser, 0);
          let data = this._own ? { dragId: this._own.id } : dataOf(dataTransfer);
          browser.sendUIMessage("dragEnter", { ...where, ...data });
        }
        dataTransfer.dropEffect = effectOf(this._ops.get(browser));
        break;
      case "dragleave":
        if (this._ops.delete(browser)) {
          browser.sendUIMessage("dragLeave");
        }
        break;
      case "drop":
        event.preventDefault();
        event.stopPropagation();
        if (this._ops.delete(browser)) {
          browser.sendUIMessage("drop", where);
        }
        break;
      case "dragend":
        this._end(where, dataTransfer.dropEffect);
        break;
    }
  },

  dragCursor(browser, { op }) {
    if (this._ops.has(browser)) {
      this._ops.set(browser, op);
    }
  },

  // From the page
  // -------------

  async dragStart(browser, message) {
    let { dragId, ops, fileName, image } = message;
    this._own = { id: dragId, browser };
    try {
      let win = browser.documentGlobal;
      let data = this._dataTransfer(win, message);
      if (fileName && !browser.isPrivate) {
        let file = await this._file(fileName);
        browser.sendUIMessage("dragFile", { dragId, path: file.path });
        data.mozSetDataAt("application/x-moz-file", file, 0);
      }
      let img = null;
      if (image) {
        img = new win.Image();
        img.src = `data:image/png;base64,${image}`;
        await img.decode().catch(() => (img = null));
      }
      let point = browser.startEngineDrag();
      if (!point || !data.mozItemCount) {
        throw new Error("the button is up again, or there is nothing to drag");
      }
      let actions =
        (ops & COPY ? DRAGDROP_ACTION_COPY : 0) |
        (ops & LINK ? DRAGDROP_ACTION_LINK : 0) |
        (ops & MOVE ? DRAGDROP_ACTION_MOVE : 0);
      let principal = Services.scriptSecurityManager.createContentPrincipal(
        browser.currentURI,
        {
          userContextId: browser.userContextId,
          privateBrowsingId: browser.isPrivate ? 1 : 0,
        }
      );
      this._start(
        browser.querySelector(".zen-engine-placeholder"),
        principal,
        data,
        actions,
        img,
        img ? message.imageX : 0,
        img ? message.imageY : 0,
        ...point
      );
    } catch (e) {
      console.warn("ZenEngineDrag: no drag", e);
      this._end({ x: 0, y: 0 }, "none");
    }
  },

  /** Tests replace this: a real drag needs a real pointer. */
  _start(...args) {
    Cc["@mozilla.org/zen/engine-drag-starter;1"]
      .getService(Ci.nsIZenEngineDragStarter)
      .startDrag(...args);
  },

  _end(where, effect) {
    let own = this._own;
    this._own = null;
    own?.browser.sendUIMessage("dragEnd", {
      ...where,
      dragId: own.id,
      op: EFFECTS[effect] || 0,
    });
  },

  /** The same types, in the same order, as for a drag out of a Gecko page. */
  _dataTransfer(win, { url, title, text, html }) {
    let data = new win.DataTransfer();
    if (url) {
      data.mozSetDataAt("text/x-moz-url", `${url}\n${title || url}`, 0);
      data.mozSetDataAt("text/uri-list", url, 0);
    }
    if (html) {
      data.mozSetDataAt("text/html", html, 0);
    }
    if (text || url) {
      data.mozSetDataAt("text/plain", text || url, 0);
    }
    return data;
  },

  /** Where the engine puts a dragged image, so that other apps can take it.
   * Kept until Dhyana quits: the other app may read it late. */
  async _file(name) {
    if (!this._dir) {
      this._dir = PathUtils.join(PathUtils.profileDir, "engines", "blink-drag");
      let clear = () =>
        IOUtils.remove(this._dir, { recursive: true, ignoreAbsent: true });
      await clear();
      IOUtils.profileBeforeChange.addBlocker("ZenEngineDrag: clear", clear);
    }
    await IOUtils.makeDirectory(this._dir, { permissions: 0o700 });
    let dir = await IOUtils.createUniqueDirectory(this._dir, "image", 0o700);
    return IOUtils.getFile(dir, lazy.DownloadPaths.sanitize(name) || "image");
  },

  viewGone(browser) {
    this._ops.delete(browser);
    if (this._own?.browser === browser) {
      this._own = null;
    }
  },
};
