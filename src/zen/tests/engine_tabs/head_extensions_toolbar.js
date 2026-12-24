/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

/* import-globals-from head.js */

ChromeUtils.defineESModuleGetters(this, {
  gZenExtensionsToolbar:
    "resource:///modules/zen/extensionstoolbar/ZenExtensionsToolbar.sys.mjs",
});

const CHROME_ONE = "a".repeat(32);
const CHROME_TWO = "b".repeat(32);
const CHROME_THREE = "c".repeat(32);

/** A plain round icon with a letter, as a PNG data URL. */
function drawIcon(letter, color) {
  let canvas = document.createElementNS(
    "http://www.w3.org/1999/xhtml",
    "canvas"
  );
  canvas.width = canvas.height = 32;
  let context = canvas.getContext("2d");
  context.fillStyle = color;
  context.beginPath();
  context.roundRect(1, 1, 30, 30, 9);
  context.fill();
  context.fillStyle = "white";
  context.font = "bold 20px sans-serif";
  context.textAlign = "center";
  context.fillText(letter, 16, 23);
  return canvas.toDataURL("image/png");
}

/** Chrome extensions that run in tabs of the mock engine. */
class FakeChrome {
  engine = "mock";
  enabled = true;
  runs = [];
  #items = [];

  add(id, name, { letter = name[0], color = "#3b6fd4", ...rest } = {}) {
    this.#items.push({
      id,
      name,
      icon: drawIcon(letter, color),
      enabled: true,
      private: false,
      needsApproval: false,
      blocked: false,
      action: { title: name, badge: "", badgeColor: 0, enabled: true },
      ...rest,
    });
    this.changed();
  }

  remove(id) {
    this.#items = this.#items.filter(item => item.id !== id);
    this.changed();
  }

  get(id) {
    return this.#items.find(item => item.id === id);
  }

  changed() {
    Services.obs.notifyObservers(null, "zen-engine-extensions-changed", "");
  }

  list() {
    return [...this.#items];
  }

  buttonsFor(browser) {
    return browser.zenEngine === "mock" ? [...this.#items] : [];
  }

  run(win, browser, item, anchor) {
    this.runs.push({ id: item.id, anchor });
  }

  manage() {}
}

/** Each toolbar test runs this with add_setup. */
async function setupExtensionsToolbar() {
  await setupEngineTabs();
  await gZenExtensionsToolbar.load();
  let real = gZenExtensionsToolbar.chrome;
  let chrome = new FakeChrome();
  gZenExtensionsToolbar.chrome = chrome;
  gZenExtensionsToolbar.resetForTesting();
  registerCleanupFunction(async () => {
    gZenExtensionsToolbar.chrome = real;
    gZenExtensionsToolbar.resetForTesting();
    await gZenExtensionsToolbar.flush();
  });
  return chrome;
}

function addonIcon(letter, color) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32">
    <rect x="1" y="1" width="30" height="30" rx="9" fill="${color}"/>
    <text x="16" y="23" font-family="sans-serif" font-weight="bold" font-size="20"
          text-anchor="middle" fill="white">${letter}</text></svg>`;
}

/** Installs an add-on with a toolbar button. */
async function loadAddon(
  id,
  name,
  { letter = name[0], color = "#c25b2a", popup = true, background } = {}
) {
  let extension = ExtensionTestUtils.loadExtension({
    useAddonManager: "temporary",
    manifest: {
      name,
      browser_specific_settings: { gecko: { id } },
      icons: { 32: "icon.svg" },
      browser_action: {
        default_title: name,
        default_icon: "icon.svg",
        ...(popup ? { default_popup: "popup.html" } : {}),
      },
    },
    background,
    files: {
      "icon.svg": addonIcon(letter, color),
      "popup.html": `<!DOCTYPE html><meta charset="utf-8"><p>${name}</p>`,
    },
  });
  await extension.startup();
  return extension;
}

const section = () => window.gZenExtensionsSection;

/** What one sees in the section, as "gecko:<id>" and "blink:<id>". */
function shownInSection() {
  return section().visibleItems.map(({ side, id }) => `${side}:${id}`);
}

function tileOf(side, id) {
  return section().visibleItems.find(
    item => item.side === side && item.id === id
  )?.tile;
}

function tileButton(side, id) {
  return tileOf(side, id).querySelector(
    ".unified-extensions-item-action-button"
  );
}

async function openExtensionsPanel() {
  EventUtils.synthesizeMouseAtCenter(section().button, {});
  let panel = await TestUtils.waitForCondition(
    () => document.getElementById("zen-extensions-panel"),
    "There is a panel"
  );
  if (panel.state !== "open") {
    await BrowserTestUtils.waitForPopupEvent(panel, "shown");
  }
  return panel;
}

async function closeExtensionsPanel() {
  let panel = document.getElementById("zen-extensions-panel");
  if (panel?.state === "open") {
    let hidden = BrowserTestUtils.waitForPopupEvent(panel, "hidden");
    panel.hidePopup();
    await hidden;
  }
}

function panelRow(side, id) {
  return [...document.querySelectorAll(".zen-extensions-row")].find(
    row => row.dataset.side === side && row.dataset.id === id
  );
}

/** Opens a context menu on `target` and returns it. */
async function openMenu(target, id) {
  Assert.ok(section().panel, "The menus are there");
  let menu = document.getElementById(id);
  let shown = BrowserTestUtils.waitForPopupEvent(menu, "shown");
  EventUtils.synthesizeMouseAtCenter(target, {
    type: "contextmenu",
    button: 2,
  });
  await shown;
  return menu;
}

function menuItem(menu, l10nId) {
  return menu.querySelector(`[data-l10n-id="${l10nId}"]`);
}

async function choose(menu, item) {
  let hidden = BrowserTestUtils.waitForPopupEvent(menu, "hidden");
  let submenu = item.closest("menupopup");
  if (submenu !== menu) {
    let shown = BrowserTestUtils.waitForPopupEvent(submenu, "shown");
    submenu.parentNode.openMenu(true);
    await shown;
    submenu.activateItem(item);
  } else {
    menu.activateItem(item);
  }
  await hidden;
}

/**
 * Drags `source` to a point of `target`. The events are made here, as there is
 * no drag service in headless mode.
 *
 * @param {Element} source
 * @param {Element} target
 * @param {number} share where on the target, along its width
 * @param {object} [options]
 * @param {number} [options.hold] how long to stay there, ms
 * @param {Function} [options.during] called before the drop
 * @param {boolean} [options.outside] leave the section again, and let go there
 */
async function dragTo(
  source,
  target,
  share = 0.5,
  { hold = 0, during = null, outside = false } = {}
) {
  let dataTransfer = new DataTransfer();
  let send = (type, element, more = {}) =>
    element.dispatchEvent(
      new DragEvent(type, {
        bubbles: true,
        cancelable: true,
        composed: true,
        dataTransfer,
        ...more,
      })
    );
  let over = () => {
    let rect = target.getBoundingClientRect();
    let place = {
      clientX: rect.left + rect.width * share,
      clientY: rect.top + rect.height / 2,
    };
    send("dragover", target, place);
  };
  send("dragstart", source);
  // The section changes once the drag is on its way.
  await new Promise(resolve => setTimeout(resolve, 20));
  await section().settled();
  over();
  await section().settled();
  if (hold) {
    await new Promise(resolve => setTimeout(resolve, hold));
    over();
  }
  await during?.();
  if (outside) {
    send("dragleave", target, { relatedTarget: gBrowser.selectedBrowser });
    dataTransfer.dropEffect = "none";
  } else {
    send("drop", target);
    dataTransfer.dropEffect = "move";
  }
  send("dragend", source);
  await section().settled();
}
