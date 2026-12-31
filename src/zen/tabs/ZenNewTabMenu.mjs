/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The menu that grows out of the "New Tab" row when it is right-clicked. The
 * row and the menu are one shape: the menu is narrower and hangs below (or
 * above) the row, joined to it by a rounded inner corner. In a collapsed
 * sidebar the menu is the wider part of the same shape.
 */

const { XPCOMUtils } = ChromeUtils.importESModule(
  "resource://gre/modules/XPCOMUtils.sys.mjs"
);

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  ContextualIdentityService:
    "moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs",
  PrivateBrowsingUtils: "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
  gZenEngineManager:
    "resource:///modules/zen/enginetabs/ZenEngineManager.sys.mjs",
  gZenEnginePrivacy:
    "resource:///modules/zen/enginetabs/ZenEnginePrivacy.sys.mjs",
  gZenEngineRouter:
    "resource:///modules/zen/enginetabs/ZenEngineRouter.sys.mjs",
});

XPCOMUtils.defineLazyPreferenceGetter(
  lazy,
  "containersEnabled",
  "privacy.userContext.enabled",
  false
);

const HTML_NS = "http://www.w3.org/1999/xhtml";
const SVG_NS = "http://www.w3.org/2000/svg";

const MENU_ID = "zen-newtab-menu";
const OPEN_ATTRIBUTE = "zen-newtab-menu-open";
const ENGINE_ATTRIBUTE = "zen-next-engine";

// Shares of the row, and px.
const MENU_SHARE = 0.62;
const MIN_MENU_WIDTH = 154;
// Room for a container's name and "Chromium" next to it.
const MIN_MENU_WIDTH_WITH_ENGINES = 204;
const MAX_MENU_WIDTH = 240;
const INNER_RADIUS = 12;
const SCREEN_MARGIN = 8;

const OTHERS = [
  { l10n: "zen-newtab-menu-split", command: "cmd_zenNewEmptySplit" },
  { l10n: "zen-newtab-menu-folder", command: "cmd_zenOpenFolderCreation" },
  { l10n: "zen-newtab-menu-space", command: "cmd_zenOpenWorkspaceCreation" },
  { l10n: "zen-newtab-menu-little", command: "cmd_zenNewLittleWindow" },
];

/**
 * The outline of the row and the menu below it, in px from the row's corner.
 *
 * @param {object} shape
 * @param {number} shape.rowWidth
 * @param {number} shape.rowHeight
 * @param {number} shape.menuWidth
 * @param {number} shape.menuHeight what is visible of it; 0 is just the row
 * @param {number} shape.radius of the outer corners
 * @param {boolean} [shape.up] the menu is above the row
 * @param {boolean} [shape.mirrored] for right-to-left
 * @returns {string} an SVG path
 */
export function menuOutline({
  rowWidth,
  rowHeight,
  menuWidth,
  menuHeight,
  radius,
  up = false,
  mirrored = false,
}) {
  const round = n => Math.round(n * 100) / 100;
  const px = x => round(mirrored ? rowWidth - x : x);
  const py = y => round(up ? rowHeight - y : y);
  const to = (x, y) => `${px(x)} ${py(y)}`;
  // A mirrored arc turns the other way.
  const arc = (r, x, y, inner = false) =>
    `A${round(r)} ${round(r)} 0 0 ${Number(inner === (up !== mirrored))} ${to(x, y)}`;

  const r = Math.min(radius, rowHeight / 2, rowWidth / 2);
  const step = menuWidth - rowWidth;
  const bottom = rowHeight + Math.max(0, menuHeight);
  if (menuHeight < 1) {
    return [
      `M${to(r, 0)}L${to(rowWidth - r, 0)}`,
      arc(r, rowWidth, r),
      `L${to(rowWidth, rowHeight - r)}`,
      arc(r, rowWidth - r, rowHeight),
      `L${to(r, rowHeight)}`,
      arc(r, 0, rowHeight - r),
      `L${to(0, r)}`,
      arc(r, r, 0),
      "Z",
    ].join("");
  }
  const end = Math.min(radius, menuHeight / 2);
  const parts = [`M${to(r, 0)}L${to(rowWidth - r, 0)}`, arc(r, rowWidth, r)];
  if (step < 0) {
    const corner = Math.min(r, -step / 2);
    const inner = Math.min(INNER_RADIUS, menuHeight / 2, -step - corner);
    parts.push(
      `L${to(rowWidth, rowHeight - corner)}`,
      arc(corner, rowWidth - corner, rowHeight),
      `L${to(menuWidth + inner, rowHeight)}`,
      arc(inner, menuWidth, rowHeight + inner, true)
    );
  } else if (step > 0) {
    const inner = Math.min(INNER_RADIUS, rowHeight - r, step / 2);
    const corner = Math.min(end, step - inner);
    parts.push(
      `L${to(rowWidth, rowHeight - inner)}`,
      arc(inner, rowWidth + inner, rowHeight, true),
      `L${to(menuWidth - corner, rowHeight)}`,
      arc(corner, menuWidth, rowHeight + corner)
    );
  }
  parts.push(
    `L${to(menuWidth, bottom - end)}`,
    arc(end, menuWidth - end, bottom),
    `L${to(end, bottom)}`,
    arc(end, 0, bottom - end),
    `L${to(0, r)}`,
    arc(r, r, 0),
    "Z"
  );
  return parts.join("");
}

class nsZenNewTabMenu {
  /** The open menu's elements and geometry; null while there is none. */
  #open = null;

  get isOpen() {
    return !!this.#open;
  }

  /** For tests. */
  get element() {
    return this.#open?.menu ?? null;
  }

  /**
   * @param {Element} button the "New Tab" row
   * @param {object} [options]
   * @param {boolean} [options.fromKeyboard] puts the focus on the first item
   */
  open(button, { fromKeyboard = false } = {}) {
    this.close({ instantly: true });

    const menu = this.#create(button);
    document.getElementById("browser").after(menu);
    menu.showPopover();

    const row = window.windowUtils.getBoundsWithoutFlushing(button);
    const mirrored = window.RTL_UI;
    const menuWidth = Math.min(
      MAX_MENU_WIDTH,
      Math.max(
        menu.querySelector(".zen-newtab-menu-side")
          ? MIN_MENU_WIDTH_WITH_ENGINES
          : MIN_MENU_WIDTH,
        Math.round(row.width * MENU_SHARE)
      )
    );
    const body = menu.querySelector(".zen-newtab-menu-body");
    menu.style.setProperty("--zen-newtab-menu-width", `${menuWidth}px`);
    const menuHeight = body.getBoundingClientRect().height;
    const below = window.innerHeight - row.bottom - SCREEN_MARGIN;
    const above = row.top - SCREEN_MARGIN;
    const up = below < menuHeight && above > below;
    // The wide part must not leave the window.
    const overhang = mirrored
      ? SCREEN_MARGIN - (row.right - menuWidth)
      : row.left + menuWidth + SCREEN_MARGIN - window.innerWidth;
    const flipped = overhang > 0 ? !mirrored : mirrored;

    menu.style.left = `${row.left}px`;
    menu.style.top = `${row.top}px`;
    menu.style.setProperty("--zen-newtab-menu-row-width", `${row.width}px`);
    menu.style.setProperty("--zen-newtab-menu-row-height", `${row.height}px`);
    menu.style.setProperty(
      "--zen-newtab-menu-room",
      `${Math.max(120, up ? above : below)}px`
    );
    menu.toggleAttribute("up", up);
    menu.toggleAttribute("flipped", flipped);

    this.#open = {
      menu,
      button,
      up,
      flipped,
      row,
      body,
      radius: parseFloat(getComputedStyle(button).borderTopLeftRadius) || 8,
      size: { menuWidth: Math.min(row.width, menuWidth), menuHeight: 0 },
      animation: null,
      listeners: new AbortController(),
      focusBefore: document.activeElement,
    };
    this.#draw();
    this.#listen();

    button.setAttribute("open", "true");
    document.documentElement.setAttribute(OPEN_ATTRIBUTE, "true");
    this.#keepSidebarShown(true);

    this.#resizeTo({ menuWidth, menuHeight }, { bounce: 0.28, duration: 0.5 });
    this.#popIn(menu.querySelectorAll(".zen-newtab-menu-part"), up);
    if (!gReduceMotion) {
      // The press that lifts the row off the sidebar.
      gZenUIManager.motion.animate(
        menu,
        { scale: [0.965, 1] },
        { type: "spring", bounce: 0.45, duration: 0.45 }
      );
    }
    if (fromKeyboard) {
      this.#items[0]?.focus({ focusVisible: true });
    } else {
      menu.focus({ focusVisible: false });
    }
  }

  close({ instantly = false } = {}) {
    if (!this.#open) {
      return;
    }
    const state = this.#open;
    const { menu, button, focusBefore } = state;
    state.listeners.abort();
    button.removeAttribute("open");
    document.documentElement.removeAttribute(OPEN_ATTRIBUTE);
    this.#keepSidebarShown(false);
    if (menu.contains(document.activeElement) && focusBefore?.isConnected) {
      focusBefore.focus({ focusVisible: false, preventScroll: true });
    }
    if (instantly || gReduceMotion) {
      state.animation?.stop();
      menu.remove();
      this.#open = null;
      return;
    }
    menu.inert = true;
    menu.setAttribute("closing", "true");
    this.#open = null;
    this.#resizeTo(
      { menuWidth: state.size.menuWidth, menuHeight: 0 },
      { bounce: 0, duration: 0.2 },
      state
    );
    gZenUIManager.motion
      .animate(menu, { opacity: [1, 1, 0] }, { duration: 0.22 })
      .then(() => menu.remove());
  }

  // Building it
  // -----------

  #element(name, className, l10nId, l10nArgs) {
    const element = document.createElementNS(HTML_NS, name);
    element.className = className;
    if (l10nId) {
      document.l10n.setAttributes(element, l10nId, l10nArgs);
    }
    return element;
  }

  #item(className, l10nId, action, l10nArgs) {
    const item = this.#element("button", `zen-newtab-menu-item ${className}`);
    item.setAttribute("role", "menuitem");
    item.tabIndex = -1;
    item.append(
      this.#element("span", "zen-newtab-menu-icon"),
      this.#element("span", "zen-newtab-menu-label", l10nId, l10nArgs)
    );
    item.addEventListener("click", event => {
      event.stopPropagation();
      action(event);
    });
    return item;
  }

  /** An item that closes the menu first, so that what it opens gets the focus. */
  #closingItem(className, l10nId, action, l10nArgs) {
    return this.#item(
      className,
      l10nId,
      event => {
        this.close();
        action(event);
      },
      l10nArgs
    );
  }

  #create(button) {
    const menu = this.#element("div", "", "zen-newtab-menu");
    menu.id = MENU_ID;
    menu.popover = "manual";
    menu.tabIndex = -1;
    menu.setAttribute("role", "menu");

    const shape = document.createElementNS(SVG_NS, "svg");
    shape.setAttribute("class", "zen-newtab-menu-shape");
    shape.setAttribute("aria-hidden", "true");
    shape.append(document.createElementNS(SVG_NS, "path"));

    const content = this.#element("div", "zen-newtab-menu-content");
    const row = this.#closingItem(
      "zen-newtab-menu-row",
      "zen-newtab-menu-tab",
      () => document.getElementById("cmd_newNavigatorTab").doCommand()
    );
    const body = this.#element("div", "zen-newtab-menu-body");
    body.setAttribute("role", "none");
    const parts = [];
    if (lazy.PrivateBrowsingUtils.enabled) {
      parts.push(
        this.#closingItem("private", "zen-newtab-menu-private", () =>
          OpenBrowserWindow({ private: true })
        )
      );
    }
    const containers = this.#createContainers();
    if (containers) {
      parts.push(containers);
    }
    parts.push(this.#createOthers());
    const engines = this.#createEngines();
    if (engines) {
      parts.push(engines);
    }
    for (const part of parts) {
      part.classList.add("zen-newtab-menu-part");
    }
    body.append(...parts);
    content.append(row, body);
    menu.append(shape, content);
    menu.toggleAttribute(
      "collapsed",
      button.getBoundingClientRect().width < MIN_MENU_WIDTH / 2
    );
    return menu;
  }

  /** Personal, Work and so on. Null where there are none. */
  #createContainers() {
    const service = lazy.ContextualIdentityService;
    const identities =
      lazy.containersEnabled &&
      !lazy.PrivateBrowsingUtils.isWindowPrivate(window)
        ? service.getPublicIdentities()
        : [];
    if (!identities.length) {
      return null;
    }
    const group = this.#element(
      "div",
      "zen-newtab-menu-containers",
      "zen-newtab-menu-containers"
    );
    group.setAttribute("role", "group");
    const manager = lazy.gZenEngineManager;
    const hasChromium =
      manager.getBackend("blink") && manager.isAvailable("blink", false);
    const add = (userContextId, ...l10n) => {
      const item = this.#closingItem(
        "container",
        l10n[0],
        () => openTrustedLinkIn(BROWSER_NEW_TAB_URL, "tab", { userContextId }),
        l10n[1]
      );
      item.dataset.usercontextid = userContextId;
      const row = this.#element("div", "zen-newtab-menu-container-row");
      row.setAttribute("role", "none");
      row.append(item);
      if (hasChromium) {
        row.append(this.#createChromiumButton(userContextId, l10n[1]));
      }
      group.append(row);
      return item;
    };
    // In a space with a container of its own, "New Tab" already uses that one.
    if (gZenWorkspaces.getActiveWorkspaceFromCache()?.containerTabId) {
      add(0, "zen-newtab-menu-container-none");
    }
    for (const { userContextId, color, icon } of identities) {
      const { style } = add(userContextId, "zen-newtab-menu-container", {
        name: service.getUserContextLabel(userContextId),
      }).querySelector(".zen-newtab-menu-icon");
      style.backgroundImage = `url("${service.getContainerIconURL(icon)}")`;
      style.fill = service.getContainerColorCode(color);
    }
    return group;
  }

  /** At the end of a container's row: the same container, in Chromium. */
  #createChromiumButton(userContextId, l10nArgs) {
    const button = this.#element(
      "button",
      "zen-newtab-menu-side",
      l10nArgs
        ? "zen-newtab-menu-container-in-blink"
        : "zen-newtab-menu-no-container-in-blink",
      l10nArgs
    );
    button.setAttribute("role", "menuitem");
    button.tabIndex = -1;
    button.append(
      this.#element("span", "zen-newtab-menu-icon"),
      this.#element("span", "", "zen-newtab-menu-blink")
    );
    button.addEventListener("click", event => {
      event.stopPropagation();
      this.close();
      gBrowser.selectedTab = lazy.gZenEngineRouter.openTab(
        window,
        "about:blank",
        "blink",
        { userContextId }
      );
      gURLBar.focus();
    });
    return button;
  }

  #createOthers() {
    const group = this.#element("div", "zen-newtab-menu-others");
    group.setAttribute("role", "none");
    const toggle = this.#item("others", "zen-newtab-menu-others", () =>
      this.#toggleOthers()
    );
    toggle.setAttribute("aria-haspopup", "true");
    toggle.setAttribute("aria-expanded", "false");
    toggle.append(this.#element("span", "zen-newtab-menu-chevron"));

    const list = this.#element("div", "zen-newtab-menu-list");
    list.setAttribute("role", "group");
    list.hidden = true;
    for (const { l10n, command } of OTHERS) {
      const node = document.getElementById(command);
      if (!node || node.getAttribute("disabled") === "true" || node.hidden) {
        continue;
      }
      list.append(
        this.#closingItem(command, l10n, event => node.doCommand(event))
      );
    }
    if (
      lazy.containersEnabled &&
      !lazy.PrivateBrowsingUtils.isWindowPrivate(window)
    ) {
      list.append(
        this.#closingItem(
          "add-container",
          "zen-newtab-menu-add-container",
          () => ContainerCreationPanel.open(window, "new_tab_button")
        ),
        this.#closingItem(
          "manage-containers",
          "zen-newtab-menu-manage-containers",
          () => openPreferences("paneContainers")
        )
      );
    }
    group.append(toggle, list);
    return group;
  }

  /** Null in builds without Chromium, where there is nothing to choose. */
  #createEngines() {
    const manager = lazy.gZenEngineManager;
    if (!manager.getBackend("blink")) {
      return null;
    }
    const group = this.#element("div", "zen-newtab-menu-engines");
    group.setAttribute("role", "group");
    const isPrivate = lazy.PrivateBrowsingUtils.isWindowPrivate(window);
    for (const engine of ["gecko", "blink"]) {
      const item = this.#closingItem(engine, `zen-newtab-menu-${engine}`, () =>
        this.openTabIn(engine)
      );
      item.dataset.engine = engine;
      // One that must be allowed first says so when it is picked.
      if (engine !== "gecko" && !manager.canOffer(engine, isPrivate)) {
        item.setAttribute("aria-disabled", "true");
        item.disabled = true;
      }
      group.append(item);
    }
    return group;
  }

  // What it does
  // ------------

  /**
   * A new tab in an engine, whatever the sites' rules say. With Zen's new tab
   * bar, the address entered there next is what opens in it.
   *
   * @param {string} engine
   */
  openTabIn(engine) {
    const reason = lazy.gZenEngineManager.blockReason(
      engine,
      lazy.PrivateBrowsingUtils.isWindowPrivate(window)
    );
    if (reason) {
      lazy.gZenEnginePrivacy.explain(window, reason);
      return;
    }
    const router = lazy.gZenEngineRouter;
    const closeToken = {};
    // An address goes into an empty tab instead of a new one.
    const tab = gBrowser.selectedTab;
    if (tab.isEmpty && !tab.hasAttribute("zen-empty-tab")) {
      router.reopenIn(tab, engine);
    }
    // Set before the bar opens, which shows it.
    router.setNextTabEngine(window, engine);
    gURLBar.setAttribute(ENGINE_ATTRIBUTE, engine);
    const forget = () => {
      window.removeEventListener("ZenURLBarClosed", onClosed);
      window.removeEventListener("unload", forget);
      router.setNextTabEngine(window, null);
      gURLBar.removeAttribute(ENGINE_ATTRIBUTE);
    };
    const onClosed = event => {
      if (!gZenUIManager.matchesCloseToken(closeToken, event)) {
        return;
      }
      gURLBar.removeAttribute(ENGINE_ATTRIBUTE);
      window.removeEventListener("ZenURLBarClosed", onClosed);
      if (event.detail.onElementPicked) {
        // The tab may only open once the address was looked up.
        setTimeout(forget, 1000);
      } else {
        forget();
      }
    };
    window.addEventListener("ZenURLBarClosed", onClosed);
    window.addEventListener("unload", forget);
    if (gZenUIManager.handleNewTab(false, false, "tab", false, closeToken)) {
      return;
    }
    // No new tab bar: an empty tab, and the address goes into the URL bar.
    forget();
    if (engine === "gecko") {
      BrowserCommands.openTab();
      return;
    }
    gBrowser.selectedTab = router.openTab(window, "about:blank", engine);
    gURLBar.focus();
  }

  #toggleOthers() {
    const { menu, body } = this.#open;
    const list = menu.querySelector(".zen-newtab-menu-list");
    const toggle = menu.querySelector(".others");
    const show = list.hidden;
    toggle.setAttribute("aria-expanded", show);
    const engines = menu.querySelector(".zen-newtab-menu-engines");
    const before = engines?.getBoundingClientRect().top;
    list.hidden = !show;
    const menuHeight = body.getBoundingClientRect().height;
    this.#resizeTo(
      { menuWidth: this.#open.size.menuWidth, menuHeight },
      { bounce: 0.18, duration: 0.4 }
    );
    if (gReduceMotion) {
      return;
    }
    if (engines) {
      const moved = before - engines.getBoundingClientRect().top;
      gZenUIManager.motion.animate(
        engines,
        { y: [moved, 0] },
        { type: "spring", bounce: 0.18, duration: 0.4 }
      );
    }
    if (show) {
      this.#popIn(list.children, this.#open.up, 0.02);
    }
  }

  // Shape and motion
  // ----------------

  #draw(state = this.#open) {
    const { menu, row, radius, up, flipped, size } = state;
    const path = menuOutline({
      rowWidth: row.width,
      rowHeight: row.height,
      ...size,
      radius,
      up,
      mirrored: flipped,
    });
    menu.querySelector("path").setAttribute("d", path);
    // The content's box starts at the row's corner, like the outline.
    menu.querySelector(".zen-newtab-menu-content").style.clipPath =
      `path("${path}")`;
  }

  /** From wherever the shape is now, also in the middle of a motion. */
  #resizeTo(size, { bounce, duration }, state = this.#open) {
    state.animation?.stop();
    const from = { ...state.size };
    const update = t => {
      for (const key of ["menuWidth", "menuHeight"]) {
        state.size[key] = Math.max(0, from[key] + (size[key] - from[key]) * t);
      }
      this.#draw(state);
    };
    if (gReduceMotion) {
      update(1);
      return;
    }
    state.animation = gZenUIManager.motion.animate(0, 1, {
      type: "spring",
      bounce,
      duration,
      onUpdate: update,
    });
  }

  #popIn(elements, up, stagger = 0.035) {
    if (gReduceMotion) {
      return;
    }
    let index = 0;
    for (const element of elements) {
      gZenUIManager.motion.animate(
        element,
        { opacity: [0, 1], y: [up ? 10 : -10, 0], scale: [0.94, 1] },
        {
          type: "spring",
          bounce: 0.25,
          duration: 0.4,
          delay: 0.04 + stagger * index++,
        }
      );
    }
  }

  #keepSidebarShown(shown) {
    if (gZenCompactModeManager.preference) {
      gZenCompactModeManager._setElementExpandAttribute(
        gZenCompactModeManager.sidebar,
        shown,
        "has-popup-menu"
      );
    }
  }

  // Closing it, and the keyboard
  // ----------------------------

  #listen() {
    const { menu, listeners } = this.#open;
    const options = { signal: listeners.signal, capture: true };
    const closeOutside = event => {
      if (!menu.contains(event.target)) {
        this.close();
      }
    };
    window.addEventListener("mousedown", closeOutside, options);
    window.addEventListener("wheel", closeOutside, options);
    window.addEventListener("popupshowing", closeOutside, options);
    window.addEventListener("resize", () => this.close(), options);
    window.addEventListener("deactivate", () => this.close(), options);
    window.addEventListener("TabSelect", () => this.close(), options);
    window.addEventListener("keydown", event => this.#onKey(event), options);
    menu.addEventListener("contextmenu", event => event.preventDefault(), {
      signal: listeners.signal,
    });
    menu.addEventListener(
      "mousemove",
      event => {
        const item = event.target.closest(
          ".zen-newtab-menu-item, .zen-newtab-menu-side"
        );
        if (item && !item.disabled && document.activeElement !== item) {
          item.focus({ focusVisible: false, preventScroll: true });
        }
      },
      { signal: listeners.signal }
    );
  }

  get #items() {
    return [
      ...this.#open.menu.querySelectorAll(".zen-newtab-menu-item:enabled"),
    ].filter(item => !item.closest("[hidden]"));
  }

  #onKey(event) {
    const items = this.#items;
    const current = document.activeElement;
    const row = current?.closest(".zen-newtab-menu-container-row");
    const index = items.indexOf(row?.firstElementChild ?? current);
    const step = by => {
      const next =
        index < 0 ? (by > 0 ? 0 : items.length - 1) : index + by + items.length;
      items[next % items.length].focus({ focusVisible: true });
    };
    const engine = current?.dataset?.engine;
    switch (event.key) {
      case "Escape":
        this.close();
        break;
      case "ArrowDown":
        step(1);
        break;
      case "ArrowUp":
        step(-1);
        break;
      case "Tab":
        step(event.shiftKey ? -1 : 1);
        break;
      case "Home":
        items[0].focus({ focusVisible: true });
        break;
      case "End":
        items.at(-1).focus({ focusVisible: true });
        break;
      case "ArrowLeft":
      case "ArrowRight":
        if (engine) {
          const other = engine === "gecko" ? "blink" : "gecko";
          items
            .find(item => item.dataset.engine === other)
            ?.focus({ focusVisible: true });
        } else if (row) {
          const toEnd = (event.key === "ArrowRight") !== window.RTL_UI;
          (toEnd ? row.lastElementChild : row.firstElementChild).focus({
            focusVisible: true,
          });
        } else if (current?.hasAttribute("aria-expanded")) {
          const wanted = (event.key === "ArrowRight") !== window.RTL_UI;
          if ((current.getAttribute("aria-expanded") === "true") !== wanted) {
            this.#toggleOthers();
          }
        }
        break;
      case "Enter":
      case " ":
        if (index < 0) {
          break;
        }
        current.click();
        break;
      default:
        // Shortcuts still work, and close it.
        if (event.ctrlKey || event.metaKey || event.altKey) {
          if (!["Control", "Meta", "Alt"].includes(event.key)) {
            this.close();
          }
          return;
        }
    }
    event.preventDefault();
    event.stopPropagation();
  }
}

export const gZenNewTabMenu = new nsZenNewTabMenu();
