# Engine tabs

The tab side of Dhyana's multi-engine tabs: a tab whose page runs in Blink,
WebKit or the test mock instead of Gecko. The engines themselves are in
`src/zen/engines/`; this folder is the only code that talks to them.

| File | What it does |
|---|---|
| `ZenEngineBrowser.mjs` | `<zen-engine-browser engine="…">`, the stand-in for `<browser>`. Loaded into a window the first time that window gets an engine tab. |
| `ZenEngineManager.sys.mjs` | Engine availability, lazy start and idle shutdown, data folders `<profile>/engines/<id>/ctx-<n>/` (in memory for private windows). |
| `ZenEngineRouter.sys.mjs` | Per-site rules in `<profile>/zen-engine-routing.json`, switching a tab's engine in place, and the tab context menu items. |
| `ZenEngineAutofill.sys.mjs`, `ZenEngineAutofillForms.sys.mjs` | Saved logins, generated passwords, addresses and cards in Blink tabs, on top of Firefox's own code. Loaded with the first form a Blink page reports. |
| `ZenEngineExtensions.sys.mjs`, `ZenEngineExtensionsUI.sys.mjs` | Chrome extensions in Blink tabs, behind `zen.engines.blink.extensions.enabled` (default off): what is installed and approved (`<profile>/zen-engine-extensions.json`), the tabs they see, their prompt, buttons and popups. The settings pane is in `src/zen/settings/sections/ZenSettingsExtensions.mjs`. |
| `../extensions-toolbar/` | The toolbar's extensions section: the buttons the user placed, of whichever engine runs the tab, the puzzle button with its panel, and which extensions are the same one in both engines (`<profile>/zen-extensions-toolbar.json`). |
| `zen-engine-tabs.css` | Engine badge on tabs and placeholder styling. Optional. |

## Cost when unused

Nothing here loads at startup. `Tabbrowser.addTab` checks the pref
`zen.engines.routing.enabled`, which the router sets only while rules exist,
before it imports anything. The tab context menu imports the router the first
time it opens. Rules are read once, at idle.

## Upstream hooks

All small, in existing patches:

- `browser/components/tabbrowser/Tabbrowser.sys.mjs`
  - the router hook in `addTab`, right after space routing;
  - `zenSetTabBrowser()`, which updates the private tab ↔ browser map and the selected browser;
  - `browsingContext?.` in `TabProgressListener.onStateChange`;
  - `reloadWithFlags` sends engine tabs straight to the engine.
- `browser/components/tabbrowser/AsyncTabSwitcher.sys.mjs`: engine tabs, which have no `remoteTab`, don't count as blank.
- `browser/base/content/browser-siteIdentity.js`: a secure page can come without a certificate.
- `browsingContext?.` in `ContentBlockingAllowList.sys.mjs`, `PageThumbs.sys.mjs` and `fullPageTranslationsPanel.js`.
- `browser/components/tabbrowser/content/tab-context-menu.js`: one call to `gZenEngineRouter.updateTabContextMenu()`.
- `toolkit/components/passwordmgr/LoginManagerParent.sys.mjs`: `showDoorhanger` takes the frame from `zenFrameContext` if the actor has one.
- `browser/components/urlbar/content/UrlbarInputBase.mjs`: `browsingContext?.` in `#isOpenedPageInBlankTargetLoading`.

## How an engine tab is made

`addTab` creates an ordinary Gecko tab but skips its load. On `TabOpen` the
router swaps the tab's `<browser>` for a `<zen-engine-browser>` in the same
stack, keeping the panel, `permanentKey` and the tab element, and moves the
tab's progress listener over. "Reopen in" does the same swap at any time,
in either direction, so a tab keeps its position, space, folder and pin.

## UI

- Tab context menu → **Reopen in** → each available engine.
- **Always open <site> in <engine>**, shown when the rules would send the tab's site to another engine.
- A small symbol on the icon of each tab with a web page, for its engine (`ZenEngineMarks`), controlled by
  `zen.engines.tab-marks`: "all" (default), "chromium" or "none". The stylesheet of engine tabs ships as `resource:///modules/zen/enginetabs/zen-engine-tabs.css` and is loaded into a
  window with its first engine tab.
- `/` and `?` open quick find when the page doesn't use them (`ZenEngineKeys`), as in Gecko tabs. What
  Enter, `n`, `N` and Escape do from there is in `src/zen/find/` for both (pref `zen.find.vim-keys`).
  With `zen.find.override-websites` the page doesn't get the two keys. Vim navigation (`h j k l`, `f`,
  `H L` and more; all in `KEYMAP` of `src/zen/find/ZenVimKeymap.sys.mjs`, pref `zen.find.vim-mode`)
  works on the page through the host's `navigate` command, with the script that Gecko tabs run too
  (`src/zen/find/ZenVimNavigationPage.js`). A link hint is clicked with real mouse events.
- Shortcuts (`ZenEngineKeys`): reserved ones and those that are Zen's (`ZenKeyboardShortcuts`, or the
  user in about:keyboard) never reach the page. It gets all others first. What it doesn't use comes back
  (`keyUnhandled`) and runs; if it does (`keyUsed`), a toast offers to run it by pressing it again,
  unless the shortcut is the website's. The same rules as in Gecko tabs.
- Chrome extensions, if they are turned on: a button in the URL bar on Chrome Web Store pages,
  buttons in the site panel of Blink tabs, and **Settings → Chrome Extensions**. An extension only
  runs once the user agreed to its permissions, and not in private windows unless allowed there.
  Not there: `chrome.windows`, side panels, tab groups, keyboard shortcuts and
  `permissions.request`. Extensions that need `contentSettings`, `nativeMessaging`, `privacy` or
  `proxy` can't be installed.
