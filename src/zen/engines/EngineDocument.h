/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#ifndef mozilla_zen_EngineDocument_h
#define mozilla_zen_EngineDocument_h

#include <stdint.h>

#include "nsStringFwd.h"

class nsIContent;

namespace mozilla::a11y {
class DocAccessibleParent;
}
namespace mozilla::dom {
class Element;
}

namespace zen {

/**
 * @brief The engine behind an accessible document that no content process
 * feeds.
 *
 * Gecko answers assistive technology about web pages from
 * DocAccessibleParents. A page of another engine gets one too, but without
 * an IPC actor: the engine fills it through its Recv* methods, and the few
 * requests that go back to the page come here (small patches in
 * src/accessible/). The document hangs under the accessible of
 * OwnerElement(), which is an outer document while this is registered.
 *
 * Main thread, parent process. Nothing here exists without accessibility.
 */
class EngineDocument {
 public:
  using Element = mozilla::dom::Element;
  using DocAccessibleParent = mozilla::a11y::DocAccessibleParent;

  virtual Element* OwnerElement() const = 0;
  virtual DocAccessibleParent* Document() const = 0;
  /** Whether the page's tab is the shown one. */
  virtual bool IsShown() const = 0;
  virtual void GetDocumentURL(nsACString& aURL) const = 0;

  /** Fires a focus event for the page's focused accessible again. */
  virtual void RestoreFocus() = 0;

  // Requests from assistive technology. aID is an accessible's id.
  virtual void TakeFocus(uint64_t aID) = 0;
  virtual void DoAction(uint64_t aID) = 0;
  /** aScrollType: nsIAccessibleScrollType. */
  virtual void ScrollTo(uint64_t aID, uint32_t aScrollType) = 0;
  virtual void SetNumericValue(uint64_t aID, double aValue) = 0;
  virtual void ReplaceText(uint64_t aID, const nsAString& aText) = 0;
  /** The ends are text leaves, or containers with child offsets. */
  virtual void SetTextSelection(uint64_t aStartID, int32_t aStartOffset,
                                uint64_t aEndID, int32_t aEndOffset) = 0;

  /** The engine document aContent holds, if any. */
  static EngineDocument* Get(const nsIContent* aContent) {
    return sCount ? Lookup(aContent) : nullptr;
  }
  /** The one whose element has, or holds, the active window's DOM focus. */
  static EngineDocument* GetFocused() {
    return sCount ? LookupFocused() : nullptr;
  }

 protected:
  virtual ~EngineDocument() = default;

  /** aElement must stay alive until it is unregistered. */
  static void Register(const nsIContent* aElement, EngineDocument* aDoc);
  static void Unregister(const nsIContent* aElement);

 private:
  static EngineDocument* Lookup(const nsIContent* aContent);
  static EngineDocument* LookupFocused();

  static uint32_t sCount;
};

}  // namespace zen

#endif  // mozilla_zen_EngineDocument_h
