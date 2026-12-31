# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

zen-toolbar-context-tabs-right =
    .label = Tabs on the right
    .accesskey = R

zen-toolbar-context-compact-mode =
    .label = Compact Mode
zen-toolbar-context-compact-mode-enable =
    .label = Enable compact mode
    .accesskey = D
zen-toolbar-context-compact-mode-just-tabs =
    .label = Hide sidebar
zen-toolbar-context-compact-mode-just-toolbar =
    .label = Hide toolbar
zen-toolbar-context-compact-mode-hide-both =
    .label = Hide both
    .accesskey = H

zen-toolbar-context-new-folder =
    .label = New Folder
    .accesskey = N

zen-tabs-newtab-paste-and-search =
    .label = Paste & Search

zen-scroll-to-selected-tab =
    .tooltiptext = Scroll to the selected tab
    .aria-label = Scroll to the selected tab

zen-scroll-to-selected-tab-label =
    .value = Scroll to tab

sidebar-zen-expand =
  .label = Expand Sidebar

sidebar-zen-create-new =
  .label = Create New

tabbrowser-unload-tab-button =
.tooltiptext =
    { $tabCount ->
        [one] Unload and switch to tab
        *[other] Unload { $tabCount } tabs and switch to the first
    }

tabbrowser-reset-pin-button =
.tooltiptext =
    { $tabCount ->
        [one] Reset and pin tab
        *[other] Reset and pin { $tabCount } tabs
    }

zen-tab-sublabel =
    { $tabSubtitle ->
        [zen-default-pinned] Back to pinned url
        [zen-default-pinned-cmd] Separate from pinned tab
        *[other] { $tabSubtitle }
    }

## The menu of the "New Tab" button

zen-newtab-menu =
    .aria-label = New tab options
zen-newtab-menu-tab = New Tab
zen-newtab-menu-private = Private
    .title = New private window
zen-newtab-menu-others = Others
zen-newtab-menu-split = Split View
zen-newtab-menu-folder = Folder
zen-newtab-menu-space = Space
zen-newtab-menu-little = Little { -brand-short-name }
# Next to "Folder" and "Space", which it's like. There's little room.
zen-newtab-menu-add-container = Container
    .title = New container
zen-newtab-menu-manage-containers = Manage…
    .title = Manage containers
zen-newtab-menu-containers =
    .aria-label = New tab in a container
# Variables:
#   $name (string) - The name of the container the new tab will be in.
zen-newtab-menu-container = { $name }
zen-newtab-menu-container-none = No Container
# At the end of a container's row while the mouse is on it: the same container,
# in Chromium. It says "Chromium".
# Variables:
#   $name (string) - The name of the container.
zen-newtab-menu-container-in-blink =
    .title = Open { $name } in Chromium
    .aria-label = Open { $name } in Chromium
zen-newtab-menu-no-container-in-blink =
    .title = Open without a container in Chromium
    .aria-label = Open without a container in Chromium
zen-newtab-menu-gecko = Firefox
zen-newtab-menu-blink = Chromium
