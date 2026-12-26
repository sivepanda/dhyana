# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

# "Zen" is the browser the data comes from, not this one. Keep it as it is.

## Progress

zen-import-progress-waiting = Close Zen to go on. The import then starts by itself.
zen-import-progress-copying = Copying your Zen setup…
# Variables:
#   $percent (Number) - How much is copied, from 0 to 1
zen-import-progress-percent = { NUMBER($percent, style: "percent", maximumFractionDigits: 0) }
zen-import-progress-restarting = Restarting { -brand-short-name }…
zen-import-progress-bar =
    .aria-label = Import progress

zen-import-cancel = Cancel
zen-import-try-again = Try Again
zen-import-restart = Restart Now

## Problems. Nothing was changed in either browser when one of these is shown.

zen-import-error-not-a-profile = This folder isn’t a Zen profile. Choose the one that has a file named “prefs.js” in it.
zen-import-error-same-profile = { -brand-short-name } is using this profile right now, so there is nothing to import.
zen-import-error-newer = This profile was last used by a newer version of Zen, and { -brand-short-name } can’t read it yet. Update { -brand-short-name }, then try again.
zen-import-error-encrypted = The databases of this profile are encrypted. { -brand-short-name } can’t read them.
# Variables:
#   $file (String) - Path of a file or folder, relative to the profile
zen-import-error-unreadable = “{ $file }” in the Zen profile can’t be read. Nothing was imported.
zen-import-error-disk-full = There isn’t enough free space on your disk. Nothing was imported.
zen-import-error-not-writable = { -brand-short-name } can’t write to its own profile folder. Nothing was imported.
zen-import-error-source-changed = The Zen profile kept changing while it was copied. Close Zen, then try again.
zen-import-error-profile-list = A new profile couldn’t be added. Restart { -brand-short-name }, then try again.
zen-import-error-unknown = Something went wrong. Nothing was imported.

## Shown after the restart

zen-import-toast-done = Your Zen setup is here
zen-import-toast-sign-in = Sign in to your account again to sync this browser too.
zen-import-toast-undone = Your other setup is back
zen-import-toast-failed = Your Zen setup couldn’t be put in place
zen-import-toast-kept = Everything is as it was before.

## Choosing a profile

zen-import-choose-folder = Choose a folder…
zen-import-folder-picker = Choose a Zen Profile
# Shown for Zen in the list of browsers to import from
zen-import-source = Everything from <strong>Zen</strong>

## Page of the welcome screen that shows the progress

zen-import-page-title = Moving in from Zen.
zen-import-page-description = Zen stays exactly as it is. { -brand-short-name } restarts when it’s done.

## Settings window

zen-settings-import-header = Import
zen-settings-import-row = Zen
zen-settings-import-row-description = Bring over your spaces, tabs, logins, extensions and settings, all at once
zen-settings-import-button = Import from Zen…
# Variables:
#   $date (Date) - When the import was done
zen-settings-import-previous = Your setup from before { DATETIME($date, dateStyle: "medium") }
zen-settings-import-previous-description = It was replaced and is kept in this profile’s folder
zen-settings-import-go-back = Go Back…
zen-settings-import-delete = Delete…

zen-settings-import-dialog-title = Import from Zen
zen-settings-import-none = No Zen profile was found on this computer. You can choose its folder yourself.
zen-settings-import-profiles =
    .aria-label = Zen profile to import
zen-settings-import-folder-button = Choose a Folder…
zen-settings-import-target =
    .aria-label = Where to import it
zen-settings-import-replace = Replace what’s in { -brand-short-name } now
zen-settings-import-replace-description = Your current tabs, spaces, history, bookmarks, passwords, extensions and settings are set aside, and you can go back to them.
zen-settings-import-new-profile = Import into a new profile
zen-settings-import-new-profile-description = Opens in a window of its own. What’s here now stays as it is.
zen-settings-import-note = You’ll have to sign in to your account again to sync. Zen itself stays exactly as it is.
zen-settings-import-start = Import and Restart
zen-settings-import-start-new = Import

zen-settings-import-go-back-title = Go back to your setup from before?
zen-settings-import-go-back-body = { -brand-short-name } restarts with what you had before the import. What you have now is set aside, and you can come back to it.
zen-settings-import-go-back-confirm = Restart and Go Back
zen-settings-import-delete-title = Delete your setup from before?
zen-settings-import-delete-body = Its tabs, history, bookmarks and passwords are deleted for good.
zen-settings-import-delete-confirm = Delete
