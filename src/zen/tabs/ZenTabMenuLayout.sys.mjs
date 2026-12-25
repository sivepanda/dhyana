/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Firefox puts the tab context menu in order after a list of its items
 * (MenuSectionLayout, TabContextMenu.MENU_SECTIONS), and refuses if the menu
 * has one that isn't listed. Zen's items are where the code that made them put
 * them, so each is listed after the item it follows.
 */

const isListed = (node, entry) =>
  [entry]
    .flat()
    .some(item =>
      node.matches(typeof item === "string" ? item : item.selector)
    );

/**
 * @param {object} layout One of TabContextMenu.MENU_SECTIONS; not changed.
 * @param {Element} rootPopup The tab context menu.
 * @param {string[]} dynamicItemSelectors Items that the layout leaves alone.
 * @returns {object} The layout with Zen's items.
 */
export function withZenItems(layout, rootPopup, dynamicItemSelectors) {
  const result = {};
  for (const [popupId, sections] of Object.entries(layout)) {
    result[popupId] = sections.map(section => ({
      ...section,
      items: [...section.items],
    }));
  }
  const isListedAnywhere = node =>
    Object.values(result)
      .flat()
      .some(({ items }) => items.some(entry => isListed(node, entry)));

  for (const [popupId, sections] of Object.entries(result)) {
    const popup =
      rootPopup.id === popupId
        ? rootPopup
        : rootPopup.querySelector(`#${popupId}`);
    const children = [...(popup?.children ?? [])];
    // What follows the last one of Firefox's stays at the end, with the items
    // of extensions.
    const last = children.findLastIndex(isListedAnywhere);
    for (const [index, node] of children.entries()) {
      if (
        !node.id ||
        index > last ||
        isListedAnywhere(node) ||
        dynamicItemSelectors.some(selector => node.matches(selector))
      ) {
        continue;
      }
      // The one before can be in another popup in this layout.
      let items = sections[0].items;
      let position = 0;
      for (const previous of children.slice(0, index).reverse()) {
        const section = sections.find(candidate =>
          candidate.items.some(entry => isListed(previous, entry))
        );
        if (section) {
          items = section.items;
          position = items.findIndex(entry => isListed(previous, entry)) + 1;
          break;
        }
      }
      items.splice(position, 0, `#${node.id}`);
    }
  }
  return result;
}
