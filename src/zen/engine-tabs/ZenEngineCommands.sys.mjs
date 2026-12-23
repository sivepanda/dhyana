/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Browser commands (menus, shortcuts, toolbar buttons) whose Firefox code needs
 * a content process, for engine tabs. Runs before the command's own listener,
 * and only does something while an engine tab is selected.
 */

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  gZenEnginePrint: "resource:///modules/zen/enginetabs/ZenEnginePrint.sys.mjs",
  viewSource: "resource:///modules/zen/enginetabs/ZenEngineContextMenu.sys.mjs",
});

const COMMANDS = {
  cmd_print: browser => lazy.gZenEnginePrint.print(browser),
  cmd_printPreviewToggle: browser => lazy.gZenEnginePrint.print(browser),
  "Browser:SavePage": browser => lazy.gZenEnginePrint.save(browser),
  "View:PageSource": browser => {
    let url = browser.currentURI.spec;
    lazy.viewSource(browser, { pageURL: url, frameURL: "" });
  },
};

const watched = new WeakSet();

function onCommand(event) {
  let run = COMMANDS[event.target.id];
  let browser = event.currentTarget.gBrowser?.selectedBrowser;
  if (!run || !browser?.isZenEngineBrowser) {
    return;
  }
  event.stopImmediatePropagation();
  event.preventDefault();
  Promise.resolve(run(browser)).catch(e =>
    console.error(`ZenEngineCommands: ${event.target.id}`, e)
  );
}

export function watchCommands(win) {
  if (!watched.has(win)) {
    watched.add(win);
    win.addEventListener("command", onCommand, true);
  }
}
