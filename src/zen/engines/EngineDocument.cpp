/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "mozilla/zen/EngineDocument.h"

#include "mozilla/dom/Element.h"
#include "nsFocusManager.h"
#include "nsHashKeys.h"
#include "nsTHashMap.h"

namespace zen {

uint32_t EngineDocument::sCount = 0;

using Registry = nsTHashMap<nsPtrHashKey<const nsIContent>, EngineDocument*>;
static Registry* sRegistry = nullptr;

void EngineDocument::Register(const nsIContent* aElement,
                              EngineDocument* aDoc) {
  if (!sRegistry) {
    sRegistry = new Registry();
  }
  sRegistry->InsertOrUpdate(aElement, aDoc);
  sCount = sRegistry->Count();
}

void EngineDocument::Unregister(const nsIContent* aElement) {
  if (!sRegistry) {
    return;
  }
  sRegistry->Remove(aElement);
  sCount = sRegistry->Count();
  if (!sCount) {
    delete sRegistry;
    sRegistry = nullptr;
  }
}

EngineDocument* EngineDocument::Lookup(const nsIContent* aContent) {
  return sRegistry->MaybeGet(aContent).valueOr(nullptr);
}

EngineDocument* EngineDocument::LookupFocused() {
  nsIContent* focused = nsFocusManager::GetFocusedElementStatic();
  // The element may have the field for input methods inside, which gets the
  // focus while the page's own text field has it.
  for (; focused; focused = focused->GetParent()) {
    if (EngineDocument* doc = Lookup(focused)) {
      return doc;
    }
  }
  return nullptr;
}

}  // namespace zen
