/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * What opens from the extensions section of a window: the panel with all
 * extensions of both engines, the menu of a Chrome extension's button, our
 * items in the menus of add-ons' buttons, and the settings of the section's own
 * button, among them the site's default engine.
 */

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  PrivateBrowsingUtils: "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
  extensionDrag:
    "resource:///modules/zen/extensionstoolbar/ZenExtensionsSection.sys.mjs",
  gZenEngineExtensionsUI:
    "resource:///modules/zen/enginetabs/ZenEngineExtensionsUI.sys.mjs",
  gZenEngineManager:
    "resource:///modules/zen/enginetabs/ZenEngineManager.sys.mjs",
  gZenEngineRouter:
    "resource:///modules/zen/enginetabs/ZenEngineRouter.sys.mjs",
  gZenExtensionsToolbar:
    "resource:///modules/zen/extensionstoolbar/ZenExtensionsToolbar.sys.mjs",
  startExtensionDrag:
    "resource:///modules/zen/extensionstoolbar/ZenExtensionsSection.sys.mjs",
});

const HTML_NS = "http://www.w3.org/1999/xhtml";
const DEFAULT_ICON =
  "chrome://browser/skin/zen-icons/selectable/extension-puzzle.svg";
const PANEL_ID = "zen-extensions-panel";
// What the user calls the engines; not translated.
const ENGINE_NAMES = { gecko: "Firefox", blink: "Chromium" };
const HOLD_MS = 350;

const otherSide = side => (side === "gecko" ? "blink" : "gecko");

export class ZenExtensionsPanel {
  #win;
  #section;
  #panel = null;
  #hold = { row: null, timer: 0, ready: false };

  constructor(win, section) {
    this.#win = win;
    this.#section = section;
    let popups = win.MozXULElement.parseXULToFragment(`
      <menupopup id="zen-extension-menu"/>
      <menupopup id="zen-extensions-button-menu">
        <menuitem class="zen-extensions-site-default"/>
        <menuseparator/>
        <menuitem class="zen-extensions-manage-gecko"
                  data-l10n-id="zen-extensions-manage-firefox"/>
        <menuitem class="zen-extensions-manage-blink"
                  data-l10n-id="zen-extensions-manage-chromium"/>
      </menupopup>`);
    let [tileMenu, buttonMenu] = popups.children;
    win.document.getElementById("mainPopupSet").append(tileMenu, buttonMenu);
    tileMenu.addEventListener("popupshowing", event => {
      if (event.target === tileMenu) {
        this.#fillChromeMenu(event);
      }
    });
    buttonMenu
      .querySelector(".zen-extensions-site-default")
      .addEventListener("command", () => this.switchSiteDefault());
    for (let side of ["gecko", "blink"]) {
      buttonMenu
        .querySelector(`.zen-extensions-manage-${side}`)
        .addEventListener("command", () => this.manage(side));
    }
  }

  #html(tag, className, ...children) {
    let element = this.#win.document.createElementNS(HTML_NS, tag);
    element.className = className;
    element.append(...children);
    return element;
  }

  #label(element, id, args) {
    this.#win.document.l10n.setAttributes(element, id, args);
    return element;
  }

  // The panel
  // ---------

  get isOpen() {
    return this.#panel?.state === "open" || this.#panel?.state === "showing";
  }

  toggle() {
    if (this.isOpen) {
      this.#panel.hidePopup();
      return;
    }
    let panel = this.#panel ?? this.#createPanel();
    this.#fill();
    let { button } = this.#section;
    button.setAttribute("open", "true");
    let isRow =
      this.#win.document.documentElement.hasAttribute("zen-single-toolbar");
    panel.openPopup(
      button,
      isRow
        ? this.#win.gZenUIManager.panelUIPosition(panel, button)
        : "bottomright topright"
    );
  }

  #createPanel() {
    let doc = this.#win.document;
    let panel = doc.createXULElement("panel");
    panel.id = PANEL_ID;
    panel.setAttribute("type", "arrow");
    panel.setAttribute("role", "dialog");
    this.#label(panel, "zen-extensions-panel");
    panel.append(this.#html("div", "zen-extensions-panel-body"));
    doc.getElementById("mainPopupSet").append(panel);
    this.#panel = panel;

    panel.addEventListener("popuphidden", event => {
      if (event.target === panel) {
        this.#section.button.removeAttribute("open");
      }
    });
    panel.addEventListener("click", event => this.#onClick(event));
    panel.addEventListener("keydown", event => this.#onKeyDown(event));
    panel.addEventListener("dragstart", event => this.#onDragStart(event));
    panel.addEventListener("dragover", event => this.#onDragOver(event));
    panel.addEventListener("dragleave", event => {
      if (!event.target.closest?.(".zen-extensions-row")) {
        return;
      }
      if (!this.#hold.row?.contains(event.relatedTarget)) {
        this.#setHold(null);
      }
    });
    panel.addEventListener("drop", event => this.#onDrop(event));
    panel.addEventListener("dragend", () => {
      this.#setHold(null);
      this.#section.endDrag();
    });
    return panel;
  }

  /** Something changed: an open panel shows it, and keeps the focus. */
  refresh() {
    if (!this.isOpen) {
      return;
    }
    let focused = this.#win.document.activeElement;
    let row = this.#panel.contains(focused)
      ? focused.closest(".zen-extensions-row")
      : null;
    let key = row?.dataset.key;
    let part = focused?.dataset?.action;
    this.#fill();
    if (key) {
      [...this.#panel.querySelectorAll(".zen-extensions-row")]
        .find(other => other.dataset.key === key)
        ?.querySelector(`[data-action="${part}"]`)
        ?.focus();
    }
  }

  #items(side) {
    let model = lazy.gZenExtensionsToolbar;
    return side === "gecko"
      ? model.addons(this.#win)
      : model
          .chromeExtensions(this.#win)
          .map(item => ({ ...item, hasButton: true }));
  }

  #fill() {
    let model = lazy.gZenExtensionsToolbar;
    // In a tab of some other engine no extension runs.
    let side = this.#section.side ?? "gecko";
    let isNone = !this.#section.side;
    let other = otherSide(side);
    let items = this.#items(side);
    let otherItems = this.#items(other);
    let parts = [this.#list(side, items, isNone)];
    if (!model.entries.some(entry => entry.placed)) {
      parts[0].append(
        this.#label(
          this.#html("p", "zen-extensions-hint"),
          items.length ? "zen-extensions-hint" : "zen-extensions-none"
        )
      );
    } else if (!items.length) {
      parts[0].append(
        this.#label(
          this.#html("p", "zen-extensions-hint"),
          "zen-extensions-none"
        )
      );
    }
    // The one it is grouped with speaks for it.
    let rest = otherItems.filter(({ id }) => {
      let pair = model.entryOf(other, id)?.[side];
      return !pair || !items.some(item => item.id === pair);
    });
    if (rest.length) {
      parts.push(this.#list(other, rest, true));
    }
    let body = this.#panel.firstElementChild;
    let scrolled = body.firstElementChild?.scrollTop ?? 0;
    let lists = this.#html("div", "zen-extensions-lists", ...parts);
    let site = this.#siteRow();
    body.replaceChildren(lists, ...(site ? [site] : []));
    lists.scrollTop = scrolled;
  }

  #list(side, items, isDim) {
    let title = this.#label(
      this.#html("h2", "zen-extensions-heading"),
      "zen-extensions-heading",
      { engine: ENGINE_NAMES[side] }
    );
    let manage = this.#label(
      this.#html("button", "zen-extensions-manage"),
      "zen-extensions-manage"
    );
    manage.dataset.action = "manage";
    manage.dataset.side = side;
    let list = this.#html("div", "zen-extensions-list");
    list.setAttribute("role", "list");
    for (let item of items) {
      list.append(...this.#rows(side, item, isDim));
    }
    let section = this.#html(
      "div",
      "zen-extensions-group",
      this.#html("div", "zen-extensions-header", title, manage),
      list
    );
    section.toggleAttribute("dim", isDim);
    return section;
  }

  #rows(side, item, isDim) {
    let model = lazy.gZenExtensionsToolbar;
    let doc = this.#win.document;
    let entry = model.entryOf(side, item.id);
    let isPlaced = !!entry?.placed;
    let other = otherSide(side);
    let partner =
      entry?.[other] &&
      this.#items(other).find(({ id }) => id === entry[other]);

    let icon = this.#html("img", "zen-extensions-icon");
    icon.alt = "";
    icon.src = this.iconOf(side, item.id, item);
    icon.classList.toggle("default-icon", icon.src === DEFAULT_ICON);
    icon.draggable = false;
    let name = this.#html("span", "zen-extensions-name", item.name);
    let text = this.#html("span", "zen-extensions-text", name);
    if (item.needsApproval) {
      text.append(
        this.#label(
          this.#html("span", "zen-extensions-detail"),
          "zen-extensions-needs-review"
        )
      );
    } else if (partner) {
      text.append(
        this.#label(
          this.#html("span", "zen-extensions-detail"),
          "zen-extensions-grouped-with",
          { name: partner.name, engine: ENGINE_NAMES[other] }
        )
      );
    }
    // Not a <button>: Gecko doesn't let one be dragged.
    let main = this.#html("div", "zen-extensions-main", icon, text);
    main.dataset.action = "run";
    main.setAttribute("role", "button");
    main.setAttribute("tabindex", "0");
    main.setAttribute("aria-disabled", isDim || !item.hasButton);
    main.title = item.name;

    let pin = this.#html("button", "zen-extensions-pin");
    pin.dataset.action = "pin";
    pin.hidden = !item.hasButton;
    pin.setAttribute("aria-pressed", isPlaced);
    this.#label(pin, isPlaced ? "zen-extensions-unpin" : "zen-extensions-pin", {
      name: item.name,
    });

    let menu = doc.createXULElement("toolbarbutton");
    menu.className = "zen-extensions-more";
    menu.dataset.action = "menu";
    // gUnifiedExtensions reads the add-on from here for its menu.
    menu.dataset.extensionid = item.id;
    menu.setAttribute("tabindex", "0");
    menu.setAttribute("closemenu", "none");
    this.#label(menu, "zen-extensions-more", { name: item.name });

    let row = this.#html(
      "div",
      "zen-extensions-row unified-extensions-item",
      this.#html("span", "zen-extensions-grip"),
      main,
      pin,
      menu
    );
    row.dataset.side = side;
    row.dataset.id = item.id;
    row.dataset.name = item.name;
    row.dataset.key = `${side}:${item.id}`;
    row.setAttribute("role", "listitem");
    row.setAttribute(
      "context",
      side === "gecko"
        ? "unified-extensions-context-menu"
        : "zen-extension-menu"
    );
    row.draggable = item.hasButton;
    let suggestion = model.suggestionFor(this.#win, side, item.id, item.name);
    return suggestion && !isDim
      ? [row, this.#suggestion(side, suggestion)]
      : [row];
  }

  #suggestion(side, { gecko, blink }) {
    let group = this.#label(
      this.#html("button", "zen-extensions-suggestion-yes"),
      "zen-extensions-suggestion-group"
    );
    group.dataset.action = "group";
    let dismiss = this.#label(
      this.#html("button", "zen-extensions-suggestion-no"),
      "zen-extensions-suggestion-dismiss"
    );
    dismiss.dataset.action = "dismiss";
    let row = this.#html(
      "div",
      "zen-extensions-suggestion",
      this.#label(
        this.#html("span", "zen-extensions-text"),
        "zen-extensions-suggestion",
        { engine: ENGINE_NAMES[otherSide(side)] }
      ),
      group,
      dismiss
    );
    row.setAttribute("role", "listitem");
    row.dataset.gecko = gecko;
    row.dataset.blink = blink;
    return row;
  }

  /** The picture of an extension: its own, already checked, or a puzzle piece. */
  iconOf(side, id, item = null) {
    if (side === "gecko") {
      return (
        WebExtensionPolicy.getByID(id)?.extension?.getPreferredIcon(32) ||
        DEFAULT_ICON
      );
    }
    item ??= lazy.gZenExtensionsToolbar
      .chromeExtensions(this.#win)
      .find(other => other.id === id);
    return item
      ? lazy.gZenEngineExtensionsUI.describeButton(item).icon
      : DEFAULT_ICON;
  }

  /** The extension of the row that `node` is in. */
  itemOf(node) {
    let row = node?.closest?.(".zen-extensions-row");
    return row
      ? { side: row.dataset.side, id: row.dataset.id, name: row.dataset.name }
      : null;
  }

  // What the panel does
  // -------------------

  #onClick(event) {
    let target = event.target.closest?.("[data-action]");
    if (!target || event.button !== 0) {
      return;
    }
    let model = lazy.gZenExtensionsToolbar;
    let item = this.itemOf(target);
    switch (target.dataset.action) {
      case "run":
        if (target.getAttribute("aria-disabled") !== "true") {
          this.#panel.hidePopup();
          this.#run(item);
        }
        break;
      case "pin":
        if (model.isPlaced(item.side, item.id)) {
          model.unplace(item.side, item.id);
        } else {
          model.place(item.side, item.id);
        }
        break;
      case "menu":
        this.#win.document
          .getElementById(
            item.side === "gecko"
              ? "unified-extensions-context-menu"
              : "zen-extension-menu"
          )
          .openPopup(target, "after_end", 0, 0, true, false, event);
        break;
      case "manage":
        this.manage(target.dataset.side);
        break;
      case "group":
      case "dismiss": {
        let { gecko, blink } = target.parentNode.dataset;
        if (target.dataset.action === "group") {
          model.group(gecko, blink);
        } else {
          model.dismissSuggestion(gecko, blink);
        }
        break;
      }
      case "site":
        this.#panel.hidePopup();
        this.switchSiteDefault();
        break;
    }
  }

  #run({ side, id }) {
    let win = this.#win;
    let { button } = this.#section;
    let browser = win.gBrowser.selectedBrowser;
    if (side === "blink") {
      let { chrome } = lazy.gZenExtensionsToolbar;
      let item = chrome.buttonsFor(browser).find(other => other.id === id);
      if (item) {
        chrome.run(win, browser, item, button);
      }
      return;
    }
    // As ext-browserAction.js does it, but from our button.
    let action = win.gUnifiedExtensions.browserActionFor(
      WebExtensionPolicy.getByID(id)
    );
    let click = { button: 0, modifiers: [] };
    if (action?.action.triggerClickOrPopup(win.gBrowser.selectedTab, click)) {
      action.lastClickInfo = click;
      win.PanelUI.showSubView(action.viewId, button);
    }
  }

  #onKeyDown(event) {
    let target = event.target.closest?.("[data-action]");
    if (!target) {
      return;
    }
    if (
      (event.key === "Enter" || event.key === " ") &&
      target.localName !== "button"
    ) {
      event.preventDefault();
      target.click();
      return;
    }
    let step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    let row = target.closest(".zen-extensions-row");
    if (step && row) {
      event.preventDefault();
      let rows = [...this.#panel.querySelectorAll(".zen-extensions-row")];
      rows
        .at((rows.indexOf(row) + step) % rows.length)
        .querySelector(`[data-action="${target.dataset.action}"]`)
        .focus();
    }
  }

  manage(side) {
    this.#panel?.hidePopup();
    if (side === "gecko") {
      this.#win.BrowserAddonUI.openAddonsMgr("addons://list/extension");
    } else {
      lazy.gZenExtensionsToolbar.chrome.manage();
    }
  }

  // Dragging from and in the panel
  // ------------------------------

  #onDragStart(event) {
    let row = event.target.closest?.(".zen-extensions-row");
    let item = this.itemOf(row);
    if (!item || !row.draggable) {
      return;
    }
    let icon = row.querySelector(".zen-extensions-icon");
    lazy.startExtensionDrag(
      event,
      { ...item, icon: icon.src, from: "panel" },
      icon
    );
    this.#win.setTimeout(() => {
      if (lazy.extensionDrag.current?.id === item.id) {
        row.setAttribute("dragged", "true");
        this.#section.arrange(true);
      }
    }, 0);
  }

  #setHold(row) {
    if (this.#hold.row === row) {
      return;
    }
    this.#win.clearTimeout(this.#hold.timer);
    this.#hold.row?.removeAttribute("merging");
    this.#hold = { row, timer: 0, ready: false };
    if (row) {
      this.#hold.timer = this.#win.setTimeout(() => {
        this.#hold.ready = true;
        row.setAttribute("merging", "true");
      }, HOLD_MS);
    }
  }

  #canMerge(dragged, item) {
    let model = lazy.gZenExtensionsToolbar;
    return (
      dragged.side !== item.side &&
      (dragged.side === "gecko"
        ? model.canGroup(dragged.id, item.id)
        : model.canGroup(item.id, dragged.id))
    );
  }

  #onDragOver(event) {
    let { current } = lazy.extensionDrag;
    if (!current) {
      return;
    }
    let row = event.target.closest?.(".zen-extensions-row");
    let item = this.itemOf(row);
    let fits = !!item && this.#canMerge(current, item);
    this.#setHold(fits ? row : null);
    if (fits) {
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
    }
  }

  #onDrop(event) {
    let { current } = lazy.extensionDrag;
    let { row, ready } = this.#hold;
    this.#setHold(null);
    if (current && ready) {
      event.preventDefault();
      let item = this.itemOf(row);
      let isGecko = current.side === "gecko";
      lazy.gZenExtensionsToolbar.group(
        isGecko ? current.id : item.id,
        isGecko ? item.id : current.id
      );
    }
  }

  // Menus
  // -----

  #menuItem(id, args, command) {
    let item = this.#win.document.createXULElement("menuitem");
    this.#label(item, id, args);
    item.addEventListener("command", command);
    return item;
  }

  #submenu(id, items) {
    let doc = this.#win.document;
    let menu = doc.createXULElement("menu");
    this.#label(menu, id);
    let popup = doc.createXULElement("menupopup");
    popup.append(...items);
    menu.append(popup);
    return menu;
  }

  /**
   * Puts what one can do with an extension's place at the top of a menu, for
   * as long as it is open.
   */
  fillMenu(popup, item) {
    let added = this.#menuItems(item);
    if (added.length) {
      added.push(this.#win.document.createXULElement("menuseparator"));
    }
    popup.prepend(...added);
    popup.setAttribute("zen-extension-items", "true");
    popup.addEventListener("popuphidden", function hidden(event) {
      if (event.target === popup) {
        popup.removeEventListener("popuphidden", hidden);
        popup.removeAttribute("zen-extension-items");
        // After the command event of the item that closed the menu.
        Services.tm.dispatchToMainThread(() =>
          added.forEach(node => node.remove())
        );
      }
    });
  }

  #menuItems(item) {
    let model = lazy.gZenExtensionsToolbar;
    let { side, id } = item;
    let entry = model.entryOf(side, id);
    if (side === "gecko" && !model.hasButton(id)) {
      return [];
    }
    let items = [];
    if (entry?.placed) {
      items.push(
        this.#menuItem("zen-extensions-menu-remove", {}, () =>
          this.#section.remove(item)
        )
      );
      // Past the ones that can be seen, not one that is hidden in this tab.
      let seen = this.#section.visibleItems.map(other =>
        model.entryOf(other.side, other.id)
      );
      let index = seen.indexOf(entry);
      let moves = [];
      if (index > 0) {
        moves.push(
          this.#menuItem("zen-extensions-menu-move-back", {}, () =>
            model.place(side, id, seen[index - 1])
          )
        );
      }
      if (index >= 0 && index < seen.length - 1) {
        moves.push(
          this.#menuItem("zen-extensions-menu-move-on", {}, () => {
            let next = model.entries.indexOf(seen[index + 1]) + 1;
            model.place(side, id, model.entries[next] ?? null);
          })
        );
      }
      if (moves.length) {
        items.push(this.#submenu("zen-extensions-menu-move", moves));
      }
    } else {
      items.push(
        this.#menuItem("zen-extensions-menu-show", {}, () =>
          model.place(side, id)
        )
      );
    }
    if (entry?.gecko && entry.blink) {
      items.push(
        this.#menuItem("zen-extensions-menu-ungroup", {}, () =>
          model.ungroup(side, id)
        )
      );
    } else {
      let isGecko = side === "gecko";
      let others = this.#items(otherSide(side))
        .filter(
          other =>
            other.hasButton &&
            (isGecko
              ? model.canGroup(id, other.id)
              : model.canGroup(other.id, id))
        )
        .map(other => {
          let choice = this.#menuItem("", {}, () =>
            model.group(isGecko ? id : other.id, isGecko ? other.id : id)
          );
          choice.removeAttribute("data-l10n-id");
          choice.setAttribute("label", other.name);
          choice.className = "menuitem-iconic";
          choice.setAttribute(
            "image",
            this.iconOf(otherSide(side), other.id, isGecko ? other : null)
          );
          return choice;
        });
      if (others.length) {
        items.push(this.#submenu("zen-extensions-menu-group", others));
      }
    }
    return items;
  }

  #fillChromeMenu(event) {
    let menu = event.target;
    let item =
      this.#section.itemOf(menu.triggerNode) ?? this.itemOf(menu.triggerNode);
    if (!item) {
      event.preventDefault();
      return;
    }
    let { chrome } = lazy.gZenExtensionsToolbar;
    let { optionsUrl, needsApproval } =
      chrome.list().find(({ id }) => id === item.id) ?? {};
    let items = [];
    if (optionsUrl && !needsApproval) {
      items.push(
        this.#menuItem("zen-extensions-menu-options", {}, () => {
          this.#panel?.hidePopup();
          chrome.openPage(this.#win, optionsUrl);
        })
      );
    }
    items.push(
      this.#menuItem("zen-extensions-menu-manage", {}, () =>
        this.manage("blink")
      )
    );
    menu.replaceChildren(...items);
    this.fillMenu(menu, item);
  }

  // The site's default engine
  // -------------------------

  /**
   * What the router's rules say about the site in front, or null if there is
   * nothing to choose.
   *
   * @returns {{uri: nsIURI, host: string, from: string, to: string,
   *   isPrivate: boolean}|null}
   */
  siteDefault() {
    let win = this.#win;
    let uri = win.gBrowser.currentURI;
    if (!uri?.schemeIs("http") && !uri?.schemeIs("https")) {
      return null;
    }
    let { engine } = lazy.gZenExtensionsToolbar.chrome;
    let isPrivate = lazy.PrivateBrowsingUtils.isWindowPrivate(win);
    if (!uri.asciiHost || !lazy.gZenEngineManager.isAvailable(engine)) {
      return null;
    }
    let from =
      lazy.gZenEngineRouter.siteDefault(uri) === engine ? "blink" : "gecko";
    return {
      uri,
      host: uri.displayHost,
      from,
      to: otherSide(from),
      isPrivate,
    };
  }

  #siteRow() {
    let site = this.siteDefault();
    if (!site) {
      return null;
    }
    let row = this.#html(
      "button",
      "zen-extensions-site",
      this.#html("span", "zen-extensions-site-icon"),
      this.#html(
        "span",
        "zen-extensions-text",
        this.#label(
          this.#html("span", "zen-extensions-name"),
          "zen-extensions-site-default",
          { engine: ENGINE_NAMES[site.to] }
        ),
        this.#label(
          this.#html("span", "zen-extensions-detail"),
          site.isPrivate
            ? "zen-extensions-site-private"
            : "zen-extensions-site-now",
          { host: site.host, engine: ENGINE_NAMES[site.from] }
        )
      )
    );
    row.dataset.action = "site";
    row.dataset.to = site.to;
    row.disabled = site.isPrivate;
    return row;
  }

  /** The context menu of the section's button. */
  async openButtonMenu(event) {
    await lazy.gZenEngineRouter.ready;
    let menu = this.#win.document.getElementById("zen-extensions-button-menu");
    let site = this.siteDefault();
    let item = menu.querySelector(".zen-extensions-site-default");
    item.hidden = item.nextElementSibling.hidden = !site;
    if (site) {
      this.#label(item, "zen-extensions-menu-site-default", {
        engine: ENGINE_NAMES[site.to],
      });
      item.disabled = site.isPrivate;
    }
    menu.querySelector(".zen-extensions-manage-blink").hidden =
      !lazy.gZenExtensionsToolbar.chrome.enabled;
    if (event.inputSource === 6 || (!event.clientX && !event.clientY)) {
      menu.openPopup(this.#section.button, "after_start", 0, 0, true);
    } else {
      menu.openPopupAtScreen(event.screenX, event.screenY, true, event);
    }
  }

  /** Sets the other engine as the site's default, and shows the tab in it. */
  switchSiteDefault() {
    let site = this.siteDefault();
    if (!site || site.isPrivate) {
      return;
    }
    let tab = this.#win.gBrowser.selectedTab;
    this.#setSiteDefault(tab, site.uri, site.to);
    this.#section.toast(
      "zen-extensions-site-toast",
      { host: site.host, engine: ENGINE_NAMES[site.to] },
      () => this.#setSiteDefault(tab, site.uri, site.from)
    );
  }

  #setSiteDefault(tab, uri, side) {
    let router = lazy.gZenEngineRouter;
    let engine =
      side === "blink" ? lazy.gZenExtensionsToolbar.chrome.engine : "gecko";
    router.setSiteDefault(uri, engine);
    let now = tab.isConnected && tab.linkedBrowser.currentURI;
    // It may be somewhere else by the time of an undo.
    if (now && now.schemeIs(uri.scheme) && now.asciiHost === uri.asciiHost) {
      router.reopenIn(tab, engine);
    }
  }
}
