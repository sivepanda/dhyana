/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The extensions section of one window's toolbar. It shows the entries of
 * gZenExtensionsToolbar that have an extension for the selected tab's engine,
 * and is where the user drags them. In windows with one toolbar it is a row
 * under the address bar, else it is at the end of the toolbar.
 *
 * A tile of an add-on is the add-on's own CustomizableUI widget; a tile of a
 * Chrome extension is made here, to look the same.
 */

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  CustomizableUI:
    "moz-src:///browser/components/customizableui/CustomizableUI.sys.mjs",
  ZenExtensionsPanel:
    "resource:///modules/zen/extensionstoolbar/ZenExtensionsPanel.sys.mjs",
  gZenEngineExtensionsUI:
    "resource:///modules/zen/enginetabs/ZenEngineExtensionsUI.sys.mjs",
  gZenExtensionsToolbar:
    "resource:///modules/zen/extensionstoolbar/ZenExtensionsToolbar.sys.mjs",
});

// Of modules that needn't be loaded for it.
const TOOLBAR_TOPIC = "zen-extensions-toolbar-changed";
const CHROME_TOPIC = "zen-engine-extensions-changed";
const BUTTON_ID = "zen-extensions-button";

// A short spring, and a curve without its overshoot for the section's size.
const SPRING = "linear(0, 0.34 12%, 0.7 24%, 0.93 38%, 1.03 55%, 1)";
const SETTLE = "cubic-bezier(0.2, 0.8, 0.2, 1)";
const MOVE_MS = 340;
const LEAVE_MS = 170;
const STAGGER_MS = 18;

// Held this long over the middle of a tile, a drag groups instead of moving.
const HOLD_MS = 450;
// How much of the toolbar the tiles may take; the rest is in the panel.
const MAX_SHARE = 0.4;

/**
 * What is being dragged, in any window. Not taken from the drag's data: a page
 * could put anything there.
 *
 * @type {{side: string, id: string, icon: string, from: string}|null}
 */
export const extensionDrag = { current: null };
export const DRAG_TYPE = "application/x-zen-extension";

export function startExtensionDrag(event, item, image) {
  extensionDrag.current = item;
  let { dataTransfer } = event;
  dataTransfer.setData(DRAG_TYPE, item.id);
  dataTransfer.effectAllowed = "move";
  if (image) {
    dataTransfer.setDragImage(image, 10, 10);
  }
  event.stopPropagation();
}

export class ZenExtensionsSection {
  #win;
  #section;
  #tiles;
  #button;
  #panel = null;

  /** The engine side shown now; undefined before the first time. */
  #side;
  /** Chrome extension's id -> its tile */
  #chromeTiles = new Map();
  #scheduled = false;
  #customizing = false;

  #animations = new Set();
  /** Tiles on their way out, over the others until their animation ends */
  #leaving = new Set();
  /** Chrome tiles that are done, but may still be on their way out */
  #gone = new Set();
  /**
   * The section as it is, or will be, at rest: what #measure() gives. Null if
   * nobody has looked yet.
   */
  #rest = null;

  /** A drag is going on: the other engine's entries are shown too. */
  #arranging = false;
  /** Where the dragged entry would go: {before: Entry|null}, or {out: true} */
  #preview = null;
  #placeholder = null;
  #merge = { tile: null, timer: 0, ready: false };
  #isOver = false;

  constructor(win) {
    this.#win = win;
    let doc = win.document;
    this.#section = doc.getElementById("zen-extensions-section");
    this.#tiles = doc.getElementById("zen-extensions-tiles");
    this.#button = doc.getElementById(BUTTON_ID);
    this.#listen();
    this.update();
    lazy.gZenExtensionsToolbar.load().catch(console.error);
  }

  #listen() {
    let win = this.#win;
    let { tabContainer } = win.gBrowser;
    for (let type of ["TabSelect", "ZenEngineChanged"]) {
      tabContainer.addEventListener(type, () => this.update());
    }

    let changed = (_subject, topic) => {
      if (topic === CHROME_TOPIC) {
        lazy.gZenExtensionsToolbar.chromeChanged();
      }
      this.#schedule();
    };
    let topics = [TOOLBAR_TOPIC, CHROME_TOPIC];
    topics.forEach(topic => Services.obs.addObserver(changed, topic));
    lazy.CustomizableUI.addListener(this);
    let resize = new win.ResizeObserver(() => this.#onResize());
    resize.observe(win.document.getElementById("nav-bar"));
    win.addEventListener(
      "unload",
      () => {
        topics.forEach(topic => Services.obs.removeObserver(changed, topic));
        lazy.CustomizableUI.removeListener(this);
        resize.disconnect();
      },
      { once: true }
    );

    // Customize mode wraps the widgets and knows nothing of our own tiles.
    win.gNavToolbox.addEventListener("customizationstarting", () => {
      this.#customizing = true;
      this.#chromeTiles.forEach(tile => tile.remove());
      this.#chromeTiles.clear();
      this.#stopAnimations();
      this.#render();
    });
    win.gNavToolbox.addEventListener("aftercustomization", () => {
      this.#customizing = false;
      this.#render();
    });

    this.#button.addEventListener("command", () => this.panel.toggle());
    for (let type of ["dragstart", "dragover", "dragleave", "drop"]) {
      this.#section.addEventListener(type, event => this.#onDrag(event));
    }
    this.#section.addEventListener("dragend", event => this.#onDragEnd(event));
    this.#section.addEventListener("keydown", event => this.#onKeyDown(event));
    // Extensions' menus and ours are filled when they open.
    for (let id of [
      "toolbar-context-menu",
      "unified-extensions-context-menu",
    ]) {
      win.document
        .getElementById(id)
        ?.addEventListener("popupshowing", event => this.#onNativeMenu(event));
    }
    this.#button.addEventListener("contextmenu", event => {
      event.preventDefault();
      event.stopPropagation();
      this.panel.openButtonMenu(event);
    });
  }

  get button() {
    return this.#button;
  }

  get tiles() {
    return this.#tiles;
  }

  get side() {
    return this.#side;
  }

  get panel() {
    this.#panel ??= new lazy.ZenExtensionsPanel(this.#win, this);
    return this.#panel;
  }

  // CustomizableUI, for all windows
  onWidgetAfterDOMChange(_node, _next, container) {
    if (container === this.#tiles) {
      this.#schedule();
    }
  }

  /** Several changes at once are one motion. */
  #schedule() {
    if (this.#scheduled || this.#win.closed) {
      return;
    }
    this.#scheduled = true;
    Services.tm.dispatchToMainThread(() => {
      this.#scheduled = false;
      if (!this.#win.closed) {
        this.#transition();
        this.#panel?.refresh();
      }
    });
  }

  /** The selected tab, or its engine, is another one. */
  update() {
    let side = lazy.gZenExtensionsToolbar.sideOf(
      this.#win.gBrowser.selectedBrowser
    );
    if (side === this.#side) {
      this.#paintChromeTiles(); // badges are per tab
      return;
    }
    let isFirst = this.#side === undefined;
    this.#side = side;
    if (isFirst) {
      this.#render();
    } else {
      this.#transition();
      this.#panel?.refresh();
    }
  }

  // What is shown
  // -------------

  #widgetNode(id) {
    if (!id) {
      return null;
    }
    let widget = lazy.CustomizableUI.getWidget(
      lazy.gZenExtensionsToolbar.widgetIdOf(id)
    );
    let node = widget?.forWindow?.(this.#win)?.node;
    return node?.parentNode === this.#tiles ? node : null;
  }

  /** The entries with a tile here: [{entry, gecko, blink}], as they are shown. */
  #shownEntries() {
    let model = lazy.gZenExtensionsToolbar;
    let usesChrome =
      !this.#customizing &&
      (this.#side === "blink" || this.#arranging || this.#chromeTiles.size);
    let there = new Map(
      usesChrome
        ? model.chromeExtensions(this.#win).map(item => [item.id, item])
        : []
    );
    let placed = model.entries.filter(entry => entry.placed);
    let { current } = extensionDrag;
    if (current && this.#preview) {
      let dragged = model.entryOf(current.side, current.id);
      placed = placed.filter(entry => entry !== dragged);
      let { before } = this.#preview;
      let index = before ? placed.indexOf(before) : -1;
      placed.splice(index < 0 ? placed.length : index, 0, {
        ...(dragged ?? { [current.side]: current.id }),
        isDragged: true,
      });
    }
    return placed.map(entry => ({
      entry,
      gecko: this.#widgetNode(entry.gecko),
      blink: there.has(entry.blink) ? this.#chromeTile(entry.blink) : null,
    }));
  }

  /** Puts the tiles in order and shows the right ones, without a motion. */
  #render() {
    let shown = this.#shownEntries();
    let known = new Set();
    let visible = [];
    let last = null;
    for (let { entry, gecko, blink } of shown) {
      let own = { gecko, blink }[this.#side] ?? null;
      let other = own === gecko ? blink : gecko;
      let isDragged = !!entry.isDragged;
      let picked = own ?? (this.#arranging ? other : null);
      if (isDragged && !picked) {
        picked = this.#placeholderTile();
      }
      for (let node of [gecko, blink, isDragged ? picked : null]) {
        if (!node || known.has(node)) {
          continue;
        }
        known.add(node);
        // CustomizableUI has the add-ons in order already.
        let isInPlace =
          node.parentNode === this.#tiles &&
          node.previousElementSibling === last;
        if (node !== gecko && !isInPlace) {
          if (last) {
            last.after(node);
          } else {
            this.#tiles.prepend(node);
          }
        }
        last = node;
      }
      if (picked && !(isDragged && this.#preview?.out)) {
        visible.push(picked);
      }
      for (let node of [gecko, blink]) {
        node?.toggleAttribute("zen-extension-dim", node === other && !own);
        node?.toggleAttribute("zen-extension-dragged", isDragged);
      }
    }
    for (let node of [...this.#tiles.children]) {
      if (node === this.#button || known.has(node)) {
        continue;
      }
      if (node === this.#placeholder || node.dataset.chromeId) {
        this.#gone.add(node);
        this.#chromeTiles.delete(node.dataset.chromeId);
      } else if (this.#side === "gecko") {
        visible.push(node); // the file isn't read yet
      }
    }
    if (this.#tiles.lastElementChild !== this.#button) {
      this.#tiles.append(this.#button);
    }
    let isDragging = !!this.#preview;
    [...visible, this.#button].forEach((node, i) => {
      node.style.order = isDragging ? i : "";
    });

    let room = this.#customizing ? Infinity : this.#room();
    let kept = new Set(visible.slice(0, room));
    for (let node of this.#tiles.children) {
      if (node !== this.#button) {
        this.#setAway(node, !kept.has(node) && !this.#customizing);
      }
    }
    this.#section.toggleAttribute("empty", !visible.length);
    this.#section.setAttribute("side", this.#side ?? "none");
    this.#section.toggleAttribute("overflowing", visible.length > room);
    this.#paintChromeTiles();
  }

  #setAway(node, isAway) {
    node.toggleAttribute("zen-extension-away", isAway);
    if (node.dataset.chromeId || node === this.#placeholder) {
      return;
    }
    // A popup opened by a shortcut or the extension still needs an anchor.
    if (isAway) {
      node.setAttribute("cui-anchorid", BUTTON_ID);
    } else if (node.getAttribute("cui-anchorid") === BUTTON_ID) {
      node.removeAttribute("cui-anchorid");
    }
  }

  get #isRow() {
    return this.#win.document.documentElement.hasAttribute(
      "zen-single-toolbar"
    );
  }

  /** How many tiles fit next to the address bar. */
  #room() {
    if (this.#isRow || this.#arranging) {
      return Infinity;
    }
    let { width } = this.#win.windowUtils.getBoundsWithoutFlushing(
      this.#win.document.getElementById("nav-bar")
    );
    let size =
      this.#win.windowUtils.getBoundsWithoutFlushing(this.#button).width || 34;
    return width ? Math.max(1, Math.floor((width * MAX_SHARE) / size) - 1) : 8;
  }

  #lastRoom = 0;
  #onResize() {
    this.#rest = null;
    let room = this.#room();
    if (room !== this.#lastRoom) {
      this.#lastRoom = room;
      this.#win.requestAnimationFrame(() => this.#render());
    }
  }

  // Tiles of Chrome extensions
  // --------------------------

  #makeTile() {
    let doc = this.#win.document;
    let tile = doc.createXULElement("toolbaritem");
    tile.className = "unified-extensions-item zen-extension-tile";
    tile.setAttribute("skipintoolbarset", "true");
    let row = doc.createXULElement("box");
    row.className = "unified-extensions-item-row-wrapper";
    let button = doc.createXULElement("toolbarbutton");
    // The classes of an add-on's button, whose look this has.
    button.className =
      "toolbarbutton-1 unified-extensions-item-action-button webextension-browser-action";
    button.setAttribute("badged", "true");
    button.setAttribute("constrain-size", "true");
    row.append(button);
    tile.append(row);
    return tile;
  }

  #setIcon(button, url) {
    // From describeButton() or Gecko's own list, so nothing to escape but quotes.
    let image = `url("${url.replace(/["\\\n]/g, encodeURIComponent)}")`;
    if (
      button.style.getPropertyValue("--webextension-toolbar-image") !== image
    ) {
      button.style.setProperty("--webextension-toolbar-image", image);
      button.style.setProperty("--webextension-toolbar-image-dark", image);
    }
  }

  #placeholderTile() {
    if (!this.#placeholder) {
      this.#placeholder = this.#makeTile();
      this.#placeholder.classList.add("zen-extension-placeholder");
    }
    this.#setIcon(
      this.#placeholder.querySelector("toolbarbutton"),
      extensionDrag.current?.icon || ""
    );
    return this.#placeholder;
  }

  #chromeTile(id) {
    let tile = this.#chromeTiles.get(id);
    if (!tile) {
      tile = this.#makeTile();
      tile.dataset.chromeId = id;
      tile.setAttribute("context", "zen-extension-menu");
      let button = tile.querySelector("toolbarbutton");
      button.addEventListener("command", () => {
        let browser = this.#win.gBrowser.selectedBrowser;
        let item = this.#chromeItem(browser, id);
        if (item) {
          lazy.gZenExtensionsToolbar.chrome.run(
            this.#win,
            browser,
            item,
            button
          );
        }
      });
      this.#chromeTiles.set(id, tile);
    }
    return tile;
  }

  #chromeItem(browser, id) {
    return lazy.gZenExtensionsToolbar.chrome
      .buttonsFor(browser)
      .find(item => item.id === id);
  }

  /** Icon, badge, title and state for the selected tab. */
  #paintChromeTiles() {
    if (!this.#chromeTiles.size) {
      return;
    }
    let model = lazy.gZenExtensionsToolbar;
    let browser = this.#win.gBrowser.selectedBrowser;
    let running = new Map(
      model.chrome.buttonsFor(browser).map(item => [item.id, item])
    );
    let there = new Map(
      model.chromeExtensions(this.#win).map(item => [item.id, item])
    );
    for (let [id, tile] of this.#chromeTiles) {
      let item = running.get(id) ?? there.get(id);
      if (!item) {
        continue;
      }
      let look = lazy.gZenEngineExtensionsUI.describeButton(item);
      let button = tile.querySelector("toolbarbutton");
      let set = (name, value) => {
        if (value) {
          if (button.getAttribute(name) !== value) {
            button.setAttribute(name, value);
          }
        } else {
          button.removeAttribute(name);
        }
      };
      this.#setIcon(button, look.icon);
      button.toggleAttribute("default-icon", look.isDefaultIcon);
      set("tooltiptext", look.title);
      set("aria-label", look.title);
      set("badge", look.badge);
      set(
        "badgeStyle",
        look.colors &&
          `background-color: ${look.colors.background}; color: ${look.colors.text}`
      );
      // Until the engine has said how its button is, it only can't be used.
      set("disabled", look.disabled && running.has(id) ? "true" : "");
      tile.dataset.name = item.name;
    }
  }

  /** gZenEngineExtensionsUI: a tab's buttons are different now. */
  buttonsChanged(browser) {
    if (browser === this.#win.gBrowser.selectedBrowser) {
      this.#paintChromeTiles();
    }
  }

  // Motion
  // ------

  get #canAnimate() {
    return (
      !this.#customizing &&
      !this.#win.matchMedia("(prefers-reduced-motion: reduce)").matches &&
      !!this.#section.getClientRects().length
    );
  }

  #stopAnimations() {
    for (let animation of this.#animations) {
      animation.cancel();
    }
    this.#animations.clear();
    for (let node of this.#leaving) {
      node.removeAttribute("zen-extension-leaving");
      this.#clearPlace(node);
    }
    this.#leaving.clear();
    this.#sweep();
  }

  #clearPlace(node) {
    node.style.insetInlineStart = node.style.top = node.style.width = "";
  }

  /** Takes out the tiles that have finished leaving. */
  #sweep() {
    for (let node of this.#gone) {
      if (!this.#leaving.has(node)) {
        node.remove();
        this.#gone.delete(node);
      }
    }
  }

  /**
   * Where the visible tiles are now, also in the middle of a motion. Along the
   * line they are measured from the section's start, which moves with its size.
   */
  #measure() {
    let isRTL = this.#win.document.dir === "rtl";
    let box = this.#tiles.getBoundingClientRect();
    let places = new Map();
    for (let node of this.#tiles.children) {
      let rect = node.getBoundingClientRect();
      if (!rect.width && !node.offsetWidth) {
        continue;
      }
      let width = node.offsetWidth;
      let middle = rect.left + rect.width / 2;
      places.set(node, {
        x: (isRTL ? box.right - middle : middle - box.left) - width / 2,
        y: rect.top + rect.height / 2 - node.offsetHeight / 2 - box.top,
        width,
        height: node.offsetHeight,
        opacity: this.#win.getComputedStyle(node).opacity,
      });
    }
    return { box, places, isRTL };
  }

  #animate(node, keyframes, options) {
    let animation = node.animate(keyframes, options);
    this.#animations.add(animation);
    // A tile that has left cancels its own move, so that counts as an end too.
    let done = () => this.#animations.delete(animation);
    animation.finished.then(done, done);
    return animation;
  }

  /**
   * Shows the entries as they are now, and moves every tile there from where
   * it is. Tiles come and go in place; the two of a group swap.
   */
  #transition() {
    if (!this.#canAnimate) {
      this.#stopAnimations();
      this.#render();
      this.#sweep();
      this.#rest = this.#arranging ? this.#measure() : null;
      return;
    }
    // At rest it is what it was: CustomizableUI may have moved things already.
    let old =
      this.#animations.size || !this.#rest ? this.#measure() : this.#rest;
    this.#stopAnimations();
    let partners = this.#partners();
    this.#render();
    let now = this.#measure();
    this.#rest = now;
    let sign = now.isRTL ? -1 : 1;
    let offset = (from, to) => `${(from.x - to.x) * sign}px ${from.y - to.y}px`;

    let entering = 0;
    for (let [node, to] of now.places) {
      let from = old.places.get(node);
      let timing = { duration: MOVE_MS, easing: SPRING };
      if (from) {
        let start = {};
        if (Math.abs(from.x - to.x) > 0.5 || Math.abs(from.y - to.y) > 0.5) {
          start.translate = offset(from, to);
        }
        if (this.#isRow && Math.abs(from.width - to.width) > 0.5) {
          start.width = `${from.width}px`;
        }
        if (Math.abs(from.opacity - to.opacity) > 0.05) {
          start.opacity = from.opacity;
        }
        if (Object.keys(start).length) {
          this.#animate(node, [{ ...start, offset: 0 }], timing);
        }
        continue;
      }
      let partner = old.places.get(partners.get(node));
      this.#animate(
        node,
        [
          {
            scale: partner ? 0.4 : 0.6,
            opacity: 0,
            translate: partner ? offset(partner, to) : "0px",
            offset: 0,
          },
          { opacity: to.opacity, offset: 0.6 },
        ],
        {
          ...timing,
          delay: partner ? 0 : Math.min(entering++, 6) * STAGGER_MS,
          fill: "backwards",
        }
      );
    }

    for (let [node, from] of old.places) {
      if (now.places.has(node) || node.parentNode !== this.#tiles) {
        continue;
      }
      // Out of the line, where it was, over what takes its place.
      let to = now.places.get(partners.get(node));
      node.setAttribute("zen-extension-leaving", "true");
      node.style.insetInlineStart = `${from.x}px`;
      node.style.top = `${from.y}px`;
      node.style.width = `${from.width}px`;
      this.#leaving.add(node);
      if (to) {
        // Together with the one that takes its place.
        let end = { translate: offset(to, from) };
        if (this.#isRow) {
          end.width = `${to.width}px`;
        }
        this.#animate(node, [{ ...end, offset: 1 }], {
          duration: MOVE_MS,
          easing: SPRING,
          fill: "forwards",
        });
      }
      this.#animate(
        node,
        [{ opacity: from.opacity }, { opacity: 0, scale: to ? 0.4 : 0.6 }],
        { duration: LEAVE_MS, easing: "ease-in", fill: "forwards" }
      ).finished.then(
        () => {
          node.removeAttribute("zen-extension-leaving");
          this.#clearPlace(node);
          this.#leaving.delete(node);
          this.#sweep();
          node.getAnimations().forEach(animation => animation.cancel());
        },
        () => {}
      );
    }

    this.#sweep();

    let size = this.#isRow ? "height" : "width";
    if (Math.abs(old.box[size] - now.box[size]) > 0.5) {
      this.#animate(
        this.#tiles,
        [{ [size]: `${old.box[size]}px`, offset: 0 }],
        { duration: MOVE_MS, easing: SETTLE }
      );
    }
  }

  /** Tile -> the tile of the same entry for the other engine */
  #partners() {
    let partners = new Map();
    for (let { gecko, blink } of lazy.gZenExtensionsToolbar.entries) {
      let one = this.#widgetNode(gecko);
      let other = blink && this.#chromeTileFor(blink);
      if (one && other) {
        partners.set(one, other);
        partners.set(other, one);
      }
    }
    return partners;
  }

  /** Made before it is needed, so that a swap knows both. */
  #chromeTileFor(id) {
    return lazy.gZenExtensionsToolbar
      .chromeExtensions(this.#win)
      .some(item => item.id === id)
      ? this.#chromeTile(id)
      : null;
  }

  // Dragging
  // --------

  /** The extension a tile stands for. */
  itemOf(node) {
    let tile = node?.closest?.(".unified-extensions-item");
    if (!tile || tile.parentNode !== this.#tiles) {
      return null;
    }
    let id = tile.dataset.chromeId;
    if (id) {
      return { side: "blink", id, name: tile.dataset.name, tile };
    }
    id = tile.dataset.extensionid;
    let name = WebExtensionPolicy.getByID(id)?.name;
    return id ? { side: "gecko", id, name, tile } : null;
  }

  /** While something is dragged, the other engine's entries can be seen too. */
  arrange(isArranging) {
    if (this.#arranging !== isArranging) {
      this.#arranging = isArranging;
      this.#section.toggleAttribute("arranging", isArranging);
      this.#transition();
    }
  }

  #setPreview(preview) {
    let same =
      preview === this.#preview ||
      (preview &&
        this.#preview &&
        preview.before === this.#preview.before &&
        preview.out === this.#preview.out);
    if (!same) {
      this.#preview = preview;
      this.#transition();
    }
  }

  #setMerge(tile) {
    if (this.#merge.tile === tile) {
      return;
    }
    let { clearTimeout, setTimeout } = this.#win;
    clearTimeout(this.#merge.timer);
    this.#merge.tile?.removeAttribute("zen-extension-merging");
    this.#merge.tile?.style.removeProperty("--zen-extension-merge-image");
    this.#merge = { tile, timer: 0, ready: false };
    if (tile) {
      this.#merge.timer = setTimeout(() => {
        this.#merge.ready = true;
        let icon = extensionDrag.current?.icon;
        if (icon) {
          tile.style.setProperty(
            "--zen-extension-merge-image",
            `url("${icon.replace(/["\\\n]/g, encodeURIComponent)}")`
          );
        }
        tile.setAttribute("zen-extension-merging", "true");
      }, HOLD_MS);
    }
  }

  #onDrag(event) {
    if (event.type === "dragstart") {
      this.#onDragStart(event);
      return;
    }
    if (!extensionDrag.current || this.#customizing) {
      return;
    }
    if (event.type === "dragleave") {
      if (!this.#section.contains(event.relatedTarget)) {
        this.#isOver = false;
        this.#setMerge(null);
        this.#setPreview(
          extensionDrag.current.from === "section"
            ? { before: null, out: true }
            : null
        );
      }
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.type === "dragover") {
      event.dataTransfer.dropEffect = "move";
      this.#isOver = true;
      this.arrange(true);
      this.#onDragOver(event);
    } else {
      this.#onDrop();
    }
  }

  #onDragStart(event) {
    let item = this.itemOf(event.target);
    if (!item || this.#customizing || !lazy.gZenExtensionsToolbar.isLoaded) {
      return;
    }
    let icon = item.tile.querySelector(".toolbarbutton-icon");
    startExtensionDrag(
      event,
      {
        side: item.side,
        id: item.id,
        name: item.name,
        icon: this.panel.iconOf(item.side, item.id),
        from: "section",
      },
      icon
    );
    this.#isOver = true;
    // Not in the event: a change to the dragged node now would end the drag.
    this.#win.setTimeout(() => {
      if (extensionDrag.current?.id === item.id) {
        let entry = lazy.gZenExtensionsToolbar.entryOf(item.side, item.id);
        let { entries } = lazy.gZenExtensionsToolbar;
        this.#preview = {
          before:
            entries
              .slice(entries.indexOf(entry) + 1)
              .find(({ placed }) => placed) ?? null,
        };
        this.arrange(true);
      }
    }, 0);
  }

  /** The entry a tile belongs to. */
  #entryAt(tile) {
    let model = lazy.gZenExtensionsToolbar;
    let item = this.itemOf(tile);
    return item && model.entryOf(item.side, item.id);
  }

  #onDragOver(event) {
    let model = lazy.gZenExtensionsToolbar;
    let { current } = extensionDrag;
    let box = this.#tiles.getBoundingClientRect();
    let isRTL = this.#win.document.dir === "rtl";
    let x = isRTL ? box.right - event.clientX : event.clientX - box.left;
    let y = event.clientY - box.top;

    // By the places the tiles are going to, or a moving tile would pull the
    // target from under the pointer.
    let hit = null;
    for (let [tile, place] of this.#rest?.places ?? []) {
      if (
        x >= place.x &&
        x < place.x + place.width &&
        (!this.#isRow || (y >= place.y - 4 && y < place.y + place.height + 4))
      ) {
        hit = { tile, place };
        break;
      }
    }
    let dragged = model.entryOf(current.side, current.id);
    let entry = hit && this.#entryAt(hit.tile);
    if (!entry) {
      this.#setMerge(null);
      if (!this.#preview || this.#preview.out || hit?.tile === this.#button) {
        this.#setPreview({ before: null });
      }
      return;
    }
    if (entry === dragged) {
      this.#setMerge(null);
      return;
    }
    let share = (x - hit.place.x) / hit.place.width;
    if (share > 0.25 && share < 0.75 && this.canMerge(current, entry)) {
      this.#setMerge(hit.tile);
      return;
    }
    this.#setMerge(null);
    let before = entry;
    if (share >= 0.5) {
      let rest = model.entries.filter(e => e.placed && e !== dragged);
      before = rest[rest.indexOf(entry) + 1] ?? null;
    }
    this.#setPreview({ before });
  }

  /** One of each engine, and neither in a group. */
  canMerge(dragged, entry) {
    let model = lazy.gZenExtensionsToolbar;
    return dragged.side === "gecko"
      ? !entry.gecko && model.canGroup(dragged.id, entry.blink)
      : !entry.blink && model.canGroup(entry.gecko, dragged.id);
  }

  mergeInto(dragged, entry) {
    if (this.canMerge(dragged, entry)) {
      lazy.gZenExtensionsToolbar.group(
        entry.gecko ?? dragged.id,
        entry.blink ?? dragged.id
      );
    }
  }

  #onDrop() {
    let { current } = extensionDrag;
    let preview = this.#preview;
    let { tile, ready } = this.#merge;
    let target = ready ? this.#entryAt(tile) : null;
    this.#isOver = true;
    if (target) {
      this.mergeInto(current, target);
    } else if (preview && !preview.out) {
      lazy.gZenExtensionsToolbar.place(
        current.side,
        current.id,
        preview.before
      );
    }
    this.endDrag();
  }

  #onDragEnd(event) {
    let { current } = extensionDrag;
    let isRemoved =
      current?.from === "section" &&
      !this.#isOver &&
      !event.dataTransfer.mozUserCancelled &&
      event.dataTransfer.dropEffect === "none";
    if (isRemoved) {
      this.remove(current);
    }
    this.endDrag();
  }

  /** The drag is over, wherever it began. */
  endDrag() {
    extensionDrag.current = null;
    this.#isOver = false;
    this.#setMerge(null);
    this.#preview = null;
    this.#arranging = false;
    this.#section.removeAttribute("arranging");
    this.#transition();
  }

  /** Out of the toolbar, with a way back. */
  remove({ side, id, name }) {
    let model = lazy.gZenExtensionsToolbar;
    let { entries } = model;
    let entry = model.entryOf(side, id);
    let next =
      entries.slice(entries.indexOf(entry) + 1).find(e => e.placed) ?? null;
    model.unplace(side, id);
    this.#toast("zen-extensions-removed-toast", { name: name ?? "" }, () =>
      model.place(side, id, entries.includes(next) ? next : null)
    );
  }

  #toast(id, args, undo) {
    let { gZenUIManager } = this.#win;
    gZenUIManager.showToast(id, {
      timeout: 6000,
      l10nArgs: args,
      button: {
        id: "zen-extensions-undo-button",
        l10nId: "zen-extensions-undo",
        command: () => {
          gZenUIManager.hideToast(id);
          undo();
        },
      },
    });
  }

  toast(...args) {
    this.#toast(...args);
  }

  // Keys and menus
  // --------------

  /**
   * As a row under the address bar the section isn't in a toolbar that
   * Firefox's arrow keys know, so it is a stop of its own there.
   */
  #onKeyDown(event) {
    if (!this.#isRow) {
      return;
    }
    let isRTL = this.#win.document.dir === "rtl";
    let step = {
      ArrowRight: isRTL ? -1 : 1,
      ArrowLeft: isRTL ? 1 : -1,
      ArrowDown: 1,
      ArrowUp: -1,
    }[event.key];
    if (!step) {
      return;
    }
    let buttons = [...this.#tiles.children]
      .filter(node => node.offsetWidth)
      .map(node =>
        node === this.#button ? node : node.querySelector("toolbarbutton")
      )
      .filter(button => !button.disabled);
    let index = buttons.findIndex(button => button.contains(event.target));
    let next = buttons[(index + step + buttons.length) % buttons.length];
    next.setAttribute("tabindex", "-1");
    next.focus();
    event.preventDefault();
    event.stopPropagation();
  }

  /** Adds our items to the menus Firefox has for add-ons' buttons. */
  #onNativeMenu(event) {
    let popup = event.target;
    if (popup !== event.currentTarget) {
      return;
    }
    let item =
      this.itemOf(popup.triggerNode) ?? this.#panel?.itemOf(popup.triggerNode);
    if (item) {
      this.panel.fillMenu(popup, item);
    }
  }

  /** gUnifiedExtensions.pinToToolbar */
  pinWidget(widgetId, isPinned) {
    lazy.gZenExtensionsToolbar.pinWidget(widgetId, isPinned);
  }

  /** The tiles one can see, in order: [{side, id, tile}]. */
  get visibleItems() {
    return [...this.#tiles.children]
      .filter(
        node =>
          node !== this.#button &&
          !node.hasAttribute("zen-extension-away") &&
          !node.hasAttribute("zen-extension-leaving") &&
          !this.#gone.has(node)
      )
      .map(node => this.itemOf(node))
      .filter(Boolean);
  }

  /** For tests: when nothing moves any more. */
  async settled() {
    do {
      await new Promise(resolve => this.#win.setTimeout(resolve, 0));
      await Promise.allSettled([...this.#animations].map(a => a.finished));
    } while (this.#scheduled || this.#animations.size);
  }
}
