# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

## The dialog that adds or changes a search

zen-site-search-dialog-add =
    .title = Add Search
zen-site-search-dialog-edit =
    .title = Edit Search
zen-site-search-dialog-add-heading = Add Search
zen-site-search-dialog-edit-heading = Edit Search
zen-site-search-dialog-buttons =
    .buttonlabelaccept = Save
    .buttonlabelextra1 = Reset to Default

zen-site-search-dialog-url = Website
zen-site-search-dialog-url-input =
    .placeholder = example.com
zen-site-search-dialog-url-hint = Enter a site you’ve searched before, or paste the address of its results page.
# Variables:
#   $host (String) - The site's address, e.g. "example.com".
zen-site-search-dialog-url-hint-site = Search for anything on { $host }, then paste the address of the results page here.
zen-site-search-dialog-url-invalid = This isn’t a web address.
zen-site-search-dialog-url-protocol = Only addresses that start with https:// or http:// can be used.
zen-site-search-dialog-url-credentials = Remove the user name or password from the address.
zen-site-search-dialog-url-host = The search can’t be part of the site’s name.
zen-site-search-dialog-url-no-query = There’s no search in this address. Search for something on the site first, or put %s where the search goes.
# Variables:
#   $host (String) - The site's address, e.g. "example.com".
zen-site-search-dialog-url-found = Found a search on { $host } in your history.
# Variables:
#   $host (String) - The site's address, e.g. "example.com".
zen-site-search-dialog-url-not-found = There’s no search on { $host } in your history. Search for something there, then paste the address of the results page here.
zen-site-search-dialog-url-choose = Choose the part you searched for.

# Followed by the parts of an address, such as "q = cats", to choose from.
zen-site-search-dialog-parts = What did you search for?
# Followed by an address in which the search is replaced with the text of
# zen-site-search-dialog-preview-terms.
zen-site-search-dialog-preview = Searches open
zen-site-search-dialog-preview-terms = your search

zen-site-search-dialog-name = Name
zen-site-search-dialog-name-missing = Give it a name.
# Variables:
#   $name (String) - The name that is taken.
zen-site-search-dialog-name-taken = There already is a search engine called “{ $name }”.
zen-site-search-dialog-keywords = Shortcut
# Variables:
#   $keyword (String) - A shortcut, e.g. "@yt".
zen-site-search-dialog-keywords-example = Type { $keyword } cats or cats { $keyword } in the address bar.
# Variables:
#   $keywords (String) - Shortcuts that come with the engine, e.g. "@ddg".
zen-site-search-dialog-keywords-others = { $keywords } already works. You can add your own.
zen-site-search-dialog-keywords-missing = Give it a shortcut, such as yt.
zen-site-search-dialog-keywords-single = A search engine can have one shortcut.
# Variables:
#   $keyword (String) - What the user typed.
zen-site-search-dialog-keywords-invalid = “{ $keyword }” can’t be a shortcut. Use letters and numbers.
# Variables:
#   $keyword (String) - A shortcut, e.g. "@yt".
#   $name (String) - The search that has it, e.g. "YouTube".
zen-site-search-dialog-keywords-taken = { $keyword } already searches { $name }.

zen-site-search-dialog-engine = Also use it as a search engine
zen-site-search-dialog-engine-description = You can then make it the default for everything you type.
