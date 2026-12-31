/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "ZenBlockedShortcuts.h"

#include "mozilla/EventDispatcher.h"
#include "mozilla/GlobalKeyListener.h"
#include "mozilla/KeyEventHandler.h"
#include "mozilla/RefPtr.h"
#include "mozilla/StaticPrefs_zen.h"
#include "mozilla/TextEvents.h"
#include "mozilla/dom/ContentList.h"
#include "mozilla/dom/Document.h"
#include "mozilla/dom/DocumentInlines.h"
#include "mozilla/dom/Element.h"
#include "mozilla/dom/KeyboardEvent.h"
#include "nsContentUtils.h"
#include "nsGkAtoms.h"
#include "nsPresContext.h"

using namespace mozilla;
using namespace mozilla::dom;

namespace zen {

static void GetOwnConflict(Element* aKey, nsAString& aConflict) {
  aKey->GetAttribute(u"zen-website-conflict"_ns, aConflict);
  if (aConflict.IsEmpty()) {
    aKey->GetAttribute(u"zen-website-conflict-default"_ns, aConflict);
  }
}

static void GetConflictFromNamedAlias(Element* aKey, nsAString& aConflict) {
  nsAutoString command;
  if (!aKey->GetAttr(nsGkAtoms::command, command) || command.IsEmpty()) {
    return;
  }
  RefPtr<ContentList> keys = aKey->OwnerDoc()->GetElementsByTagName(u"key"_ns);
  for (uint32_t i = 0, length = keys->Length(); i < length; ++i) {
    Element* named = keys->Item(i);
    if (!named || named == aKey || !named->HasID() ||
        !named->AttrValueIs(kNameSpaceID_None, nsGkAtoms::command, command,
                            eCaseMatters)) {
      continue;
    }
    GetOwnConflict(named, aConflict);
    if (!aConflict.IsEmpty()) {
      return;
    }
  }
}

static void GetConflict(Element* aKey, nsAString& aConflict) {
  GetOwnConflict(aKey, aConflict);
  if (aConflict.IsEmpty() && !aKey->HasID()) {
    GetConflictFromNamedAlias(aKey, aConflict);
  }
}

bool ZenBlockedShortcuts::IsOverridable(const WidgetKeyboardEvent& aEvent) {
  if (!StaticPrefs::zen_keyboard_shortcuts_override_page_shortcuts()) {
    return false;
  }
  if (aEvent.mMessage != eKeyDown && aEvent.mMessage != eKeyPress) {
    return false;
  }
  if (!aEvent.IsTrusted() || aEvent.mIsRepeat) {
    return false;
  }
  return aEvent.IsControl() || aEvent.IsAlt() || aEvent.IsMeta();
}

void ZenBlockedShortcuts::OnKeyEventPreventedByContent(
    GlobalKeyListener* aListener, KeyboardEvent* aKeyEvent) {
  WidgetKeyboardEvent* widgetEvent =
      aKeyEvent->WidgetEventPtr()->AsKeyboardEvent();
  if (!widgetEvent || !widgetEvent->IsHandledInRemoteProcess() ||
      !widgetEvent->DefaultPreventedByContent() ||
      widgetEvent->mFlags.mMultipleActionsPrevented ||
      !IsOverridable(*widgetEvent)) {
    return;
  }

  RefPtr<Element> key = FindKey(aListener, aKeyEvent);
  if (!key) {
    return;
  }
  nsAutoString conflict;
  GetConflict(key, conflict);
  if (conflict.EqualsLiteral("website")) {
    return;
  }
  widgetEvent->mFlags.mMultipleActionsPrevented = true;

  RefPtr<Document> doc = key->OwnerDoc();
  bool defaultAction = true;
  nsContentUtils::DispatchEventOnlyToChrome(doc, key, u"ZenShortcutBlocked"_ns,
                                            CanBubble::eYes, Cancelable::eYes,
                                            &defaultAction);
  if (defaultAction || !key->IsInComposedDoc() ||
      key->GetBoolAttr(nsGkAtoms::disabled)) {
    return;
  }

  // Same as KeyEventHandler::DispatchXULKeyCommand.
  nsContentUtils::DispatchXULCommand(
      key, true, nullptr, nullptr, aKeyEvent->CtrlKey(), aKeyEvent->AltKey(),
      aKeyEvent->ShiftKey(), aKeyEvent->MetaKey());
}

void ZenBlockedShortcuts::OnKeyPressSuppressedByContent(
    Element* aFrameElement, const WidgetKeyboardEvent& aEvent) {
  if (!aFrameElement || aEvent.mMessage != eKeyPress ||
      !IsOverridable(aEvent)) {
    return;
  }
  RefPtr<nsPresContext> presContext =
      aFrameElement->OwnerDoc()->GetPresContext();
  if (!presContext) {
    return;
  }

  WidgetKeyboardEvent localEvent(aEvent);
  localEvent.mFlags.mPropagationStopped = false;
  localEvent.mFlags.mImmediatePropagationStopped = false;
  localEvent.MarkAsHandledInRemoteProcess();
  localEvent.mFlags.mOnlySystemGroupDispatch = true;
  localEvent.PreventDefault(false);

  AutoHandlingUserInputStatePusher userInputStatePusher(true, &localEvent);
  RefPtr<Element> frameElement = aFrameElement;
  nsEventStatus status = nsEventStatus_eIgnore;
  EventDispatcher::Dispatch(frameElement, presContext, &localEvent, nullptr,
                            &status);
}

bool ZenBlockedShortcuts::IsPreferredByZen(KeyEventHandler* aHandler) {
  if (!StaticPrefs::zen_keyboard_shortcuts_override_page_shortcuts()) {
    return false;
  }
  RefPtr<Element> key = aHandler->GetHandlerElement();
  if (!key) {
    return false;
  }
  nsAutoString conflict;
  GetConflict(key, conflict);
  return conflict.EqualsLiteral("zen");
}

uint32_t ZenBlockedShortcuts::RankOf(Element* aKey) {
  // Set by CustomKeys.
  nsAutoString assigned;
  aKey->GetAttribute(u"zen-user-assigned"_ns, assigned);
  uint32_t rank = assigned.IsEmpty() ? 0 : 10;

  Element* keyset = aKey->GetParentElement();
  nsAutoString keysetId;
  if (keyset) {
    keyset->GetId(keysetId);
  }
  if (keysetId.EqualsLiteral("mainKeyset")) {
    return rank + 2;
  }
  if (!keysetId.EqualsLiteral("zenKeyset")) {
    return rank;
  }
  nsAutoString id;
  aKey->GetId(id);
  bool switchesSpace = StringBeginsWith(id, u"zen-workspace-switch-"_ns) &&
                       !id.EqualsLiteral("zen-workspace-switch-10");
  return rank + (switchesSpace ? 1 : 3);
}

static bool AreForSameEvent(KeyEventHandler* aHandler,
                            KeyEventHandler* aOther) {
  for (nsAtom* type :
       {nsGkAtoms::keydown, nsGkAtoms::keypress, nsGkAtoms::keyup}) {
    if (aHandler->EventTypeEquals(type) != aOther->EventTypeEquals(type)) {
      return false;
    }
  }
  return true;
}

// The listener of a keyset, set by
// XULKeySetGlobalKeyListener::AttachKeyHandler.
static XULKeySetGlobalKeyListener* ListenerOf(nsIContent* aKeyset) {
  return static_cast<XULKeySetGlobalKeyListener*>(
      aKeyset->GetProperty(nsGkAtoms::listener));
}

bool ZenBlockedShortcuts::IsOutranked(KeyEventHandler* aHandler,
                                      KeyboardEvent* aKeyEvent,
                                      uint32_t aCharCode,
                                      const IgnoreModifierState& aIgnore) {
  RefPtr<Element> key = aHandler->GetHandlerElement();
  if (!key) {
    return false;
  }
  uint32_t rank = RankOf(key);
  RefPtr<ContentList> keysets =
      key->OwnerDoc()->GetElementsByTagName(u"keyset"_ns);
  for (uint32_t i = 0; i < keysets->Length(); ++i) {
    // As their base class, which has this one as a friend.
    RefPtr<GlobalKeyListener> listener = ListenerOf(keysets->Item(i));
    if (!listener) {
      continue;
    }
    listener->EnsureHandlers();
    if (listener->IsDisabled()) {
      continue;
    }
    for (KeyEventHandler* other = listener->mHandler; other;
         other = other->GetNextHandler()) {
      if (other == aHandler || !AreForSameEvent(aHandler, other) ||
          !other->KeyEventMatched(aKeyEvent, aCharCode, aIgnore) ||
          !listener->CanHandle(other, true)) {
        continue;
      }
      RefPtr<Element> otherKey = other->GetHandlerElement();
      if (otherKey && RankOf(otherKey) > rank) {
        return true;
      }
    }
  }
  return false;
}

already_AddRefed<Element> ZenBlockedShortcuts::FindShortcut(
    KeyboardEvent* aKeydown) {
  const WidgetKeyboardEvent* keydown =
      aKeydown->WidgetEventPtr()->AsKeyboardEvent();
  nsCOMPtr<nsINode> node =
      nsINode::FromEventTargetOrNull(aKeydown->GetOriginalTarget());
  if (!keydown || !node) {
    return nullptr;
  }
  RefPtr<Document> doc = node->OwnerDoc();
  // Most <key>s are for keypress.
  WidgetKeyboardEvent widgetEvent(*keydown);
  widgetEvent.mMessage = eKeyPress;
  widgetEvent.mCharCode = keydown->PseudoCharCode();
  if (widgetEvent.mCharCode) {
    widgetEvent.mKeyCode = 0;
  }
  widgetEvent.mFlags.mPropagationStopped = false;
  widgetEvent.mFlags.mImmediatePropagationStopped = false;
  RefPtr<nsPresContext> presContext = doc->GetPresContext();
  RefPtr<KeyboardEvent> keypress =
      NS_NewDOMKeyboardEvent(doc, presContext, &widgetEvent);

  RefPtr<Element> found;
  RefPtr<ContentList> keysets = doc->GetElementsByTagName(u"keyset"_ns);
  for (uint32_t i = 0; i < keysets->Length(); ++i) {
    RefPtr<GlobalKeyListener> listener = ListenerOf(keysets->Item(i));
    if (!listener) {
      continue;
    }
    for (KeyboardEvent* event : {keypress.get(), aKeydown}) {
      RefPtr<KeyboardEvent> keyEvent = event;
      RefPtr<Element> key = FindKey(listener, keyEvent);
      // DevTools' keyset comes first in the document, but listens later.
      if (key && (!found || RankOf(key) > RankOf(found))) {
        found = std::move(key);
      }
    }
  }
  return found.forget();
}

already_AddRefed<Element> ZenBlockedShortcuts::FindKey(
    GlobalKeyListener* aListener, KeyboardEvent* aKeyEvent) {
  KeyEventHandler* handler = aListener->HasHandlerForEvent(aKeyEvent).mHandler;
  if (!handler || !aListener->CanHandle(handler, true)) {
    return nullptr;
  }
  return handler->GetHandlerElement();
}

}  // namespace zen
