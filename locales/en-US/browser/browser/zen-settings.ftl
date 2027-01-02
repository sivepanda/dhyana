# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

zen-settings-window-title =
    .title = Settings

zen-settings-window-restart-note = Takes effect after restarting { -brand-short-name }

## Sidebar

zen-settings-window-pane-general = General
zen-settings-window-pane-appearance = Appearance
zen-settings-window-pane-tabs = Tabs
zen-settings-window-pane-integrations = Integrations
zen-settings-window-pane-containers = Containers
zen-settings-window-pane-engine-extensions = Chrome Extensions
zen-settings-window-pane-links = Links
zen-settings-window-pane-search = Search
zen-settings-window-pane-language = Language
zen-settings-window-pane-shortcuts = Shortcuts
zen-settings-window-pane-vim = Vim Keys
zen-settings-window-pane-advanced = Advanced
zen-settings-window-filter =
    .placeholder = Search
zen-settings-window-filter-results = Search Results
zen-settings-window-filter-no-results = No settings match your search.
zen-settings-window-filter-more = Search in More Settings
# The settings on the page about:preferences, which comes from Firefox.
zen-settings-window-filter-firefox = Firefox Settings
zen-settings-window-link-privacy = Privacy & Security
zen-settings-window-link-passwords = Passwords & Autofill
zen-settings-window-link-permissions = Permissions
zen-settings-window-link-accessibility = Accessibility
zen-settings-window-link-mods = Mods
zen-settings-window-link-more = More Settings
zen-settings-window-link-donate = Donate
zen-settings-window-link-about = About { -brand-short-name }

## General

zen-settings-window-default-browser = { -brand-short-name } works best as your default browser
zen-settings-window-default-browser-button = Set { -brand-short-name } as Default
zen-settings-window-startup-header = Startup
zen-settings-window-launch-on-login = Open { -brand-short-name } automatically when your computer starts up
zen-settings-window-restore-session = Open previous windows and tabs
zen-settings-window-continue-where-left-off = Continue where you left off
zen-settings-window-check-default-browser = Always check if { -brand-short-name } is your default browser
zen-settings-window-downloads-header = Downloads
zen-settings-window-download-location = Download location
zen-settings-window-download-location-other =
    .label = Other…
zen-settings-window-download-location-ask =
    .label = Ask every time
zen-settings-window-download-location-picker = Choose Download Folder

zen-settings-window-updates-header = Updates
zen-settings-window-update-version = Version { $version }
zen-settings-window-update-check = Check for Updates…
zen-settings-window-update-history = Update history
zen-settings-window-update-history-button = Show…

## Appearance

zen-settings-window-layout-header = Layout
zen-settings-window-layout = Toolbar layout
zen-settings-window-layout-single = Single toolbar
zen-settings-window-layout-multiple = Multiple toolbars
zen-settings-window-layout-collapsed = Collapsed sidebar
zen-settings-window-tabs-right = Show tabs on the right
zen-settings-window-newtab-button = Show the new tab button in the tab list
zen-settings-window-newtab-button-top = Keep the new tab button above the tabs
zen-settings-window-toolbar-tint = Tint pane toolbars with the page color
zen-settings-window-toolbar-tint-description = In split view, each pane’s toolbar takes the color of its page.
zen-settings-window-backdrop-header = Window
zen-settings-window-backdrop = Window backdrop
zen-settings-window-backdrop-description = The material Windows draws behind { -brand-short-name }’s windows
zen-settings-window-backdrop-mica =
    .label = Mica
zen-settings-window-backdrop-mica-alt =
    .label = Mica Alt
zen-settings-window-backdrop-acrylic =
    .label = Acrylic

## Tabs

zen-settings-window-tabs-header = Behavior
zen-settings-window-tabs-links-in-tabs = Open links in tabs instead of new windows
zen-settings-window-tabs-switch-to-new = When opening links or media in a new tab, switch to it immediately
zen-settings-window-tabs-app-links-next-to-active = Open links from apps next to your active tab
zen-settings-window-tabs-recently-used-on-close = Go to the most recently used tab when closing a tab
zen-settings-window-tabs-close-on-back = Close a tab when going back with no history
zen-settings-window-tabs-warn-on-close = Ask before closing multiple tabs
zen-settings-window-engine-marks = Symbol for the engine on tabs
zen-settings-window-engine-marks-description = A flame for Firefox, a ring for Chromium.
zen-settings-window-engine-marks-all =
    .label = Both
zen-settings-window-engine-marks-chromium =
    .label = Chromium only
zen-settings-window-engine-marks-none =
    .label = None
zen-settings-window-tabs-warn-on-quit =
    { PLATFORM() ->
        [macos] Warn before quitting with ⌘Q
        [windows] Warn before quitting with Ctrl+Shift+Q
       *[other] Warn before quitting with Ctrl+Q
    }
zen-settings-window-ctrl-tab-header = Ctrl+Tab
zen-settings-window-tabs-ctrl-tab-recent = Cycle through tabs in recently used order
zen-settings-window-tabs-ctrl-tab-ignore-pending = Skip tabs that aren’t loaded
zen-settings-window-tabs-ctrl-tab-ignore-essentials = Skip Essentials
zen-settings-window-pinned-header = Pinned Tabs
zen-settings-window-pinned-restore = Restore pinned tabs to their pinned page on startup
zen-settings-window-pinned-separate-essentials = Keep separate Essentials for each container
zen-settings-window-integrations-description = Hover a pinned tab or an Essential to see what is new on it, read with that tab’s own session. Nothing is sent anywhere else.
zen-settings-window-integrations-enabled = Show live previews when hovering pinned tabs and Essentials
zen-settings-window-integrations-services-header = Services
zen-settings-window-integrations-calendar = Today’s events on Google Calendar tabs
zen-settings-window-integrations-gmail = Unread mail on Gmail tabs
zen-settings-window-integrations-notion = Recent pages on Notion tabs
zen-settings-window-integrations-figma = Recent files on Figma tabs
zen-settings-window-spaces-header = Spaces
zen-settings-window-spaces-sync-pinned-only = Only sync pinned tabs between windows
zen-settings-window-spaces-force-container = Switch to the space where a container is set as default when opening container tabs
zen-settings-window-spaces-hide-default-container = Hide the container indicator for a space’s default container

## Containers

zen-settings-window-containers-description = Containers keep cookies and logins separate. Drag to reorder them.
zen-settings-window-containers-add = Add Container…
zen-settings-window-containers-edit =
    .title = Edit
zen-settings-window-containers-remove =
    .title = Remove
zen-settings-window-containers-remove-title = Remove this container?
# Variables:
#   $count (Number): number of tabs that will be closed
zen-settings-window-containers-remove-body =
    { $count ->
        [one] Removing this container closes { $count } container tab.
       *[other] Removing this container closes { $count } container tabs.
    }
zen-settings-window-containers-remove-confirm = Remove
zen-settings-window-containers-remove-cancel = Cancel

## Chrome extensions in Blink tabs

zen-settings-window-engine-extensions-description = Extensions from the Chrome Web Store, for tabs that use Chromium. While you have any, Chromium regularly asks Google for updates to them. Firefox add-ons are separate and work in Firefox tabs.
zen-settings-window-engine-extensions-enabled = Allow Chrome extensions
zen-settings-window-engine-extensions-later = Takes effect when Chromium next starts. Close your Chromium tabs or restart the browser.
zen-settings-window-engine-extensions-add-header = Add an extension
zen-settings-window-engine-extensions-add-field =
    .placeholder = Chrome Web Store link or extension id
    .aria-label = Chrome Web Store link or extension id
zen-settings-window-engine-extensions-add = Add…
zen-settings-window-engine-extensions-add-invalid = This isn’t a link to an extension in the Chrome Web Store.
zen-settings-window-engine-extensions-adding = Getting it. You will be asked before it runs.
zen-settings-window-engine-extensions-list-header = Your extensions
zen-settings-window-engine-extensions-none = You have no Chrome extensions.
zen-settings-window-engine-extensions-toggle =
    .aria-label = On
zen-settings-window-engine-extensions-private = Allow in private windows
zen-settings-window-engine-extensions-options = Options
zen-settings-window-engine-extensions-review = Review…
zen-settings-window-engine-extensions-waiting = Off until you review what it asks for.
zen-settings-window-engine-extensions-blocked = Off: it needs access that extensions don’t get here.
zen-settings-window-engine-extensions-remove =
    .title = Remove
zen-settings-window-engine-extensions-remove-title = Remove this extension?
# Variables:
#   $name (String): the name of the extension
zen-settings-window-engine-extensions-remove-body = This removes { $name } and what it stored.
zen-settings-window-engine-extensions-remove-confirm = Remove
zen-settings-window-engine-extensions-remove-cancel = Cancel
zen-settings-window-engine-extensions-errors-header = Not added
zen-settings-window-engine-extensions-dismiss =
    .title = Dismiss

## Links

zen-settings-window-little-header = Little { -brand-short-name }
zen-settings-window-little-description = Little { -brand-short-name } is a smaller, simpler { -brand-short-name } window, perfect for links from other apps or temporary links you don’t want in the main { -brand-short-name } window.
zen-settings-window-little-global-shortcut = Open Little { -brand-short-name } with its shortcut from any app
# Variables:
#   $shortcut (String): the keyboard shortcut, e.g. ⌥⌘N
zen-settings-window-little-global-shortcut-key = Open Little { -brand-short-name } when I press { $shortcut } in any app
zen-settings-window-little-external-links = Links from other apps open in Little { -brand-short-name }
zen-settings-window-glance-header = Glance
zen-settings-window-glance-description = Glance opens a link in a preview on top of the current tab. It’s perfect for quick lookups.
# What a search for settings calls the next one, whatever the keys are.
zen-settings-window-glance-trigger-any = Open Glance when clicking on links with a key held
zen-settings-window-glance-trigger = Open Glance when clicking on links with { $shortcut } held
zen-settings-window-glance-external-links = Open Glance when clicking on links to other sites
zen-settings-window-glance-external-links-note = This only affects Essentials and pinned tabs
zen-settings-window-space-routing = Choose where links open inside { -brand-short-name }.
zen-settings-window-space-routing-button = Space Routing…

## Search

zen-settings-window-search-engine = Default search engine
zen-settings-window-search-suggestions = Show search suggestions
zen-settings-window-search-suggestions-private = Show search suggestions in private windows
zen-settings-window-site-search-key = Key that starts searching a site
# Variables:
#   $symbol (String) - What shortcuts start with, "@" or "!".
zen-settings-window-site-search-key-description = Press it after typing a site or its shortcut without { $symbol } in the address bar.
zen-settings-window-site-search-key-tab =
    .label = Tab
zen-settings-window-site-search-key-tab-or-space =
    .label = Tab or Space
zen-settings-window-site-search-symbol = Shortcuts start with
# Variables:
#   $shortcut (String) - A shortcut with the chosen symbol, "@yt" or "!yt".
zen-settings-window-site-search-symbol-description = Type { $shortcut } cats or cats { $shortcut } in the address bar to search YouTube. An unknown shortcut is searched as typed.
# The names of these two are read by screen readers, only the symbols are shown.
zen-settings-window-site-search-symbol-at =
    .label = @
    .aria-label = @, at sign
zen-settings-window-site-search-symbol-exclamation =
    .label = !
    .aria-label = !, exclamation mark
zen-settings-window-searches-header = Site Searches and Engines
# Variables:
#   $symbol (String) - What shortcuts start with, "@" or "!".
zen-settings-window-searches-description = Type { $symbol } in the address bar to see all of them.
zen-settings-window-searches-default = Default search engine
zen-settings-window-searches-local = Searches within { -brand-short-name }
zen-settings-window-search-offer = Offer to add sites you search
zen-settings-window-search-offer-description = When you search a site that isn’t in the list, a button in the address bar adds it.
# Followed by sites from the user's history, each with a button that adds it.
zen-settings-window-search-suggested-header = Sites You Search
zen-settings-window-search-suggested-description = From your browsing history on this device. Add one to search it from the address bar.
# Variables:
#   $name (String) - The name of the website, e.g. "YouTube".
zen-settings-window-search-suggested-add = Add
    .aria-label = Add { $name }
# Variables:
#   $keyword (String) - A shortcut, e.g. "@yt".
#   $name (String) - The search that has it, e.g. "YouTube".
zen-settings-window-searches-conflict = { $keyword } searches { $name } instead
zen-settings-window-searches-edit =
    .title = Edit
zen-settings-window-searches-reset =
    .title = Reset to Default
zen-settings-window-searches-remove =
    .title = Remove
zen-settings-window-search-add = Add Search…
zen-settings-window-search-restore = Restore Defaults
zen-settings-window-search-restore-title = Restore the default searches?
zen-settings-window-search-restore-body = This brings back the search engines and sites that come with { -brand-short-name } the way they were. The ones you added stay.
zen-settings-window-search-restore-confirm = Restore
zen-settings-window-search-restore-cancel = Cancel

## Language

zen-settings-window-language = { -brand-short-name } language
zen-settings-window-language-note = Changing it could make it easier for websites to track you.
zen-settings-window-language-more =
    .label = More Languages…
zen-settings-window-website-languages = Preferred languages for websites
zen-settings-window-website-languages-button = Choose…
zen-settings-window-translations-header = Translations
zen-settings-window-translations-enabled = Translate web pages
zen-settings-window-translations-offer = Offer to translate pages in other languages
zen-settings-window-translations-languages = Languages to always or never translate
zen-settings-window-translations-button = Translation Settings…
zen-settings-window-spelling-header = Spell check
zen-settings-window-spellcheck = Check your spelling as you type
zen-settings-window-dictionaries = Dictionaries
zen-settings-window-dictionaries-download = Download Dictionaries…

## Shortcuts

zen-settings-window-shortcuts-search =
    .placeholder = Type a feature name or shortcut
zen-settings-window-shortcuts-header = Keyboard Shortcuts
zen-settings-window-shortcuts-description = Select a shortcut, then click its keys to record new ones. Press Delete to remove it or Escape to cancel.
zen-settings-window-vim-find = Vim keys for quick find
zen-settings-window-vim-find-description = Press / or ? on a page to search it, Enter to keep the match, then n and N to go through the others.
zen-settings-window-vim-mode = Vim navigation
zen-settings-window-vim-mode-description = After Enter, or from its own shortcut, use the browser with single keys until you press Escape: h j k l to scroll, f to click a link, H and L for the previous and next page, J and K for the tabs, T to search them, cw to change space. Press g? there to see all keys.
zen-settings-window-vim-more = Change its keys, or turn it off on some websites
zen-settings-window-vim-more-button = Vim Keys…
zen-settings-window-find-override = Use / on every website
zen-settings-window-find-override-description = Open quick find even where a website has its own use for the key. In text fields it still types.
zen-settings-window-shortcuts-customized = Your Shortcuts
zen-settings-window-shortcuts-conflict =
    .aria-label = When a website uses the same shortcut
zen-settings-window-shortcuts-conflict-both =
    .label = Use Both
zen-settings-window-shortcuts-conflict-zen =
    .label = Prefer { -brand-short-name }
zen-settings-window-shortcuts-conflict-website =
    .label = Prefer Website
zen-settings-window-shortcuts-conflict-both-description = Press a shortcut once to use the website’s shortcut. Press it twice to use { -brand-short-name }’s shortcut.
zen-settings-window-shortcuts-conflict-zen-description = When a website uses the same shortcut, { -brand-short-name }’s shortcut always runs.
zen-settings-window-shortcuts-conflict-website-description = When a website uses the same shortcut, the website’s shortcut always runs.
zen-settings-window-shortcuts-conflict-reserved-description = { -brand-short-name } always runs this shortcut, so websites can’t take it over.
# When several of the browser's own shortcuts have the same keys.
# Variables:
#   $names (String) - The names of the others, e.g. "Switch to Space 1".
zen-settings-window-shortcuts-clash-wins = Same keys as { $names }. This one runs.
# Variables:
#   $name (String) - The name of the shortcut that runs, e.g. "Select Tab 1".
zen-settings-window-shortcuts-clash-loses = Doesn’t run: { $name } has the same keys and runs instead.
zen-settings-window-shortcuts-reset-one = Reset Shortcut to Default
zen-settings-window-shortcuts-more = •••
    .title = More
zen-settings-window-shortcuts-menu-remove =
    .label = Remove Shortcut
zen-settings-window-shortcuts-menu-reset-all =
    .label = Reset All Shortcuts
zen-settings-window-shortcuts-menu-extensions =
    .label = Extension Shortcuts…
zen-settings-window-shortcuts-unassigned = ---
zen-settings-window-shortcuts-recording = Press keys…
zen-settings-window-shortcuts-no-window = Open a { -brand-short-name } window to see and change its shortcuts.
zen-settings-window-shortcuts-no-results = No shortcuts match your search.

## Vim keys

# Variables:
#   $shortcut (String) - The keys that begin vim navigation, e.g. "Alt+;".
zen-settings-window-vim-description = Press { $shortcut } on a page to use the browser with single keys, and Escape to stop.
zen-settings-window-vim-description-no-shortcut = Use the browser with single keys, and Escape to stop. It begins with its shortcut, which you removed under Shortcuts, or with Enter in quick find.
zen-settings-window-vim-sites-header = Websites Without Vim Keys
zen-settings-window-vim-sites-description = On these websites and their subdomains, all keys are for the page.
zen-settings-window-vim-site =
    .placeholder = example.com
    .aria-label = Website
zen-settings-window-vim-site-add = Add
zen-settings-window-vim-site-invalid = That isn’t the address of a website.
# Variables:
#   $site (String) - The website in the browser window, e.g. "example.com".
zen-settings-window-vim-site-current = Add { $site }
zen-settings-window-vim-site-remove =
    .title = Remove
zen-settings-window-vim-keys-header = Keys
zen-settings-window-vim-keys-description = Click a key to change it, then press the new one, or up to three keys one after the other. Press Delete to remove it or Escape to cancel.
zen-settings-window-vim-recording = Press keys…
zen-settings-window-vim-add =
    .title = Add Another Key
zen-settings-window-vim-reset =
    .title = Reset to Default
zen-settings-window-vim-reset-all = Reset All Keys
zen-settings-window-vim-reset-all-title = Reset all vim keys?
zen-settings-window-vim-reset-all-body = Every key goes back to the one { -brand-short-name } comes with.
zen-settings-window-vim-reset-all-confirm = Reset
zen-settings-window-vim-cancel = Cancel
zen-settings-window-vim-invalid = Vim keys are single keys, without Ctrl, Alt or the like. This one can’t be used.
# Variables:
#   $keys (String) - Keys that were typed, e.g. "g".
#   $other (String) - Keys of the same command that begin like them, e.g. "gg".
zen-settings-window-vim-clash-own = { $keys } can’t be used together with { $other }: one of them is the beginning of the other.
zen-settings-window-vim-clash-title = Use { $keys } here instead?
# Variables:
#   $keys (String) - Keys that were typed, e.g. "gg".
#   $name (String) - What they do now, e.g. "Go to the top".
zen-settings-window-vim-clash-same = { $keys } is already used for “{ $name }”.
# Variables:
#   $keys (String) - Keys that were typed, e.g. "g".
#   $other (String) - Keys that begin with them, e.g. "gg".
#   $name (String) - What those do, e.g. "Go to the top".
zen-settings-window-vim-clash-starts = { $keys } is the beginning of { $other }, which is used for “{ $name }”. Both can’t work.
# Variables:
#   $keys (String) - Keys that were typed, e.g. "ga".
#   $other (String) - Keys that they begin with, e.g. "g".
#   $name (String) - What those do, e.g. "Go to the top".
zen-settings-window-vim-clash-started = { $keys } begins with { $other }, which is used for “{ $name }”. Both can’t work.
zen-settings-window-vim-clash-body = If you use { $keys } here, the others lose their keys.
zen-settings-window-vim-clash-confirm = Use Here

# What the keys do, one line each.
zen-settings-window-vim-key-left = Scroll left
zen-settings-window-vim-key-down = Scroll down
zen-settings-window-vim-key-up = Scroll up
zen-settings-window-vim-key-right = Scroll right
zen-settings-window-vim-key-halfDown = Half a page down
zen-settings-window-vim-key-halfUp = Half a page up
zen-settings-window-vim-key-top = Go to the top
zen-settings-window-vim-key-bottom = Go to the bottom
zen-settings-window-vim-key-links = Click a link or button
zen-settings-window-vim-key-linksInNewTab = Open a link in a new tab
zen-settings-window-vim-key-focusField = Go to the first text field
zen-settings-window-vim-key-back = Previous page
zen-settings-window-vim-key-forward = Next page
zen-settings-window-vim-key-reload = Reload
zen-settings-window-vim-key-switchEngine = Switch between Chromium and Firefox
zen-settings-window-vim-key-copyAddress = Copy the page’s address
zen-settings-window-vim-key-copyLink = Copy a link’s address
zen-settings-window-vim-key-openCopied = Open what you copied
zen-settings-window-vim-key-openCopiedInNewTab = Open what you copied in a new tab
zen-settings-window-vim-key-nextTab = Next tab
zen-settings-window-vim-key-previousTab = Previous tab
zen-settings-window-vim-key-firstTab = First tab
zen-settings-window-vim-key-lastTab = Last tab
zen-settings-window-vim-key-closeTab = Close the tab
zen-settings-window-vim-key-reopenTab = Reopen the last closed tab
zen-settings-window-vim-key-openAddress = Open an address
zen-settings-window-vim-key-newTab = New tab
zen-settings-window-vim-key-searchTabs = Search your tabs
zen-settings-window-vim-key-searchSpaces = Change space
zen-settings-window-vim-key-nextSpace = Next space
zen-settings-window-vim-key-previousSpace = Previous space
zen-settings-window-vim-key-find = Find in the page
zen-settings-window-vim-key-findBackwards = Find backwards
zen-settings-window-vim-key-nextMatch = Next match
zen-settings-window-vim-key-previousMatch = Previous match
zen-settings-window-vim-key-help = Show all keys
zen-settings-window-vim-key-leave = End the search, then leave

## Sync

zen-settings-window-sync-signed-out = Take { -brand-short-name } with you
zen-settings-window-sync-signed-out-description = Sign in to sync your spaces, bookmarks, passwords and more across devices.
zen-settings-window-sync-sign-in = Sign In…
zen-settings-window-sync-account-header = Account
zen-settings-window-sync-manage-account = Manage Account
zen-settings-window-sync-not-verified = This account needs to be verified
zen-settings-window-sync-login-failed = Sign in again to keep syncing
zen-settings-window-sync-sign-in-again = Sign In Again…
zen-settings-window-sync-header = Sync
zen-settings-window-sync-settings = Sync Settings…
zen-settings-window-dialog-done = Done
zen-settings-window-dialog-close =
    .title = Close
    .aria-label = Close
zen-settings-window-sync-off = Sync is turned off
zen-settings-window-sync-turn-on = Turn On Sync…
zen-settings-window-sync-status = Status
zen-settings-window-sync-status-syncing = Syncing…
zen-settings-window-sync-status-never = Not synced yet
zen-settings-window-sync-status-just-now = Updated just now
# Variables:
#   $date (Date): when the last sync finished
zen-settings-window-sync-status-date = Updated { DATETIME($date, dateStyle: "medium", timeStyle: "short") }
zen-settings-window-sync-now = Sync Now
zen-settings-window-sync-engine-spaces = Spaces
zen-settings-window-sync-spaces-unpinned = Include unpinned tabs
zen-settings-window-sync-spaces-unpinned-description = Also sync the regular tabs of each space, not just your pinned tabs and folders.
zen-settings-window-sync-engine-bookmarks = Bookmarks
zen-settings-window-sync-engine-history = History
zen-settings-window-sync-engine-tabs = Open tabs
zen-settings-window-sync-engine-passwords = Passwords
zen-settings-window-sync-engine-addons = Add-ons
zen-settings-window-sync-engine-prefs = Settings
zen-settings-window-sync-note = Synced data is end-to-end encrypted.
zen-settings-window-sync-connect-device = Connect Another Device…
zen-settings-window-sync-sign-out = Sign Out…
zen-settings-window-sync-more = More Sync Settings…

## Advanced

zen-settings-window-browsing-header = Browsing
zen-settings-window-smooth-scroll = Use smooth scrolling
zen-settings-window-autoscroll = Use autoscrolling
zen-settings-window-caret-browsing = Always use the cursor keys to navigate within pages
zen-settings-window-find-as-you-type = Search for text when you start typing
zen-settings-window-media-header = Media
zen-settings-window-drm = Play DRM-controlled content
zen-settings-window-pip-toggle = Show picture-in-picture video controls
zen-settings-window-pip-auto = Enable picture-in-picture when you leave a video tab
zen-settings-window-window-header = Window
zen-settings-window-haptic-feedback = Haptic feedback when reordering tabs
zen-settings-window-drag-from-content = Drag the window from the top of the page
zen-settings-window-compact-flash-popup = Briefly show the toolbar when switching tabs in compact mode
zen-settings-window-performance-header = Performance
zen-settings-window-chromium-allowed-header = Chromium tabs with less protection
zen-settings-window-chromium-allowed-description = You allowed these with “Use Chromium Anyway”. Without them, such pages open in Firefox.
zen-settings-window-chromium-allowed-trackers = Strict tracking protection without tracker blocking
zen-settings-window-chromium-allowed-private-trackers = Private windows without tracker blocking
zen-settings-window-chromium-allowed-private-fingerprinting = Private windows without all of Firefox’s protection against being recognized
zen-settings-window-chromium-allowed-all = All windows, whatever protection is missing
zen-settings-window-chromium-allowed-undo = Stop Allowing
zen-settings-window-more-settings = More Settings…
