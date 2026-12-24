# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

## The extensions section of the toolbar
## Variables:
##   $engine (String): "Firefox" or "Chromium", the kind of tab an extension
##     runs in. Not translated.

zen-extensions-section =
    .aria-label = Extensions
zen-extensions-button =
    .label = Extensions
    .tooltiptext = Extensions
zen-extensions-undo =
    .tooltiptext = Undo
    .aria-label = Undo

# Variables:
#   $name (String): the name of the extension
zen-extensions-removed-toast = { $name } was removed from the toolbar

## The panel with all extensions

zen-extensions-panel =
    .aria-label = Extensions
zen-extensions-heading = { $engine } extensions
zen-extensions-manage = Manage
zen-extensions-hint = Drag an extension to the toolbar, or pin it, to keep it at hand.
zen-extensions-none = No extensions run in these tabs yet.
zen-extensions-needs-review = Needs your review

# Variables:
#   $name (String): the name of the extension it shares a button with
zen-extensions-grouped-with = { $engine }: { $name }

# Variables:
#   $name (String): the name of the extension
zen-extensions-pin =
    .title = Show in toolbar
    .aria-label = Show { $name } in toolbar
# Variables:
#   $name (String): the name of the extension
zen-extensions-unpin =
    .title = Remove from toolbar
    .aria-label = Remove { $name } from toolbar
# Variables:
#   $name (String): the name of the extension
zen-extensions-more =
    .tooltiptext = More options
    .aria-label = More options for { $name }

## An extension of the same name for the other engine

zen-extensions-suggestion = { $engine } has one too. Share a button?
zen-extensions-suggestion-group = Group
zen-extensions-suggestion-dismiss =
    .title = Keep them apart
    .aria-label = Keep them apart

## The default engine of the site in front
## Variables:
##   $host (String): the site, like example.com

zen-extensions-site-default = Set { $engine } as default for this site
zen-extensions-site-now = { $host } opens in { $engine }
zen-extensions-site-private = Not available in private windows
zen-extensions-site-toast = { $host } now opens in { $engine }

## Menus

zen-extensions-menu-site-default =
    .label = Set { $engine } as Default for This Site
zen-extensions-manage-firefox =
    .label = Manage Firefox Extensions
zen-extensions-manage-chromium =
    .label = Manage Chromium Extensions
zen-extensions-menu-show =
    .label = Show in Toolbar
zen-extensions-menu-remove =
    .label = Remove from Toolbar
zen-extensions-menu-move =
    .label = Move
zen-extensions-menu-move-back =
    .label = Toward the Start
zen-extensions-menu-move-on =
    .label = Toward the End
zen-extensions-menu-group =
    .label = Group With
zen-extensions-menu-ungroup =
    .label = Ungroup
zen-extensions-menu-options =
    .label = Extension Options
zen-extensions-menu-manage =
    .label = Manage Extension
