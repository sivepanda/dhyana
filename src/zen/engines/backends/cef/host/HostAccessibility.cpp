/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "HostAccessibility.h"

#include <stdio.h>
#include <string.h>

#include <algorithm>
#include <unordered_map>

#include "DhyanaHostAccessibility.h"
#include "HostCommon.h"
#include "include/cef_parser.h"

namespace dhyana {

namespace {

// DevTools message ids of ours start here, away from CEF's own (from 1).
constexpr int kFirstMessage = 0x41000000;

using NameMap = std::unordered_map<std::string, int>;

#define DHYANA_AX_PAIR(name, str) {str, DHYANA_AX_ROLE_##name},
const NameMap& Roles() {
  static const NameMap* map = new NameMap{DHYANA_AX_ROLES(DHYANA_AX_PAIR)};
  return *map;
}
#undef DHYANA_AX_PAIR
#define DHYANA_AX_PAIR(name, str) {str, DHYANA_AX_STATE_##name},
const NameMap& States() {
  static const NameMap* map = new NameMap{DHYANA_AX_STATES(DHYANA_AX_PAIR)};
  return *map;
}
#undef DHYANA_AX_PAIR
#define DHYANA_AX_PAIR(name, str) {str, DHYANA_AX_EVENT_##name},
const NameMap& Events() {
  static const NameMap* map = new NameMap{DHYANA_AX_EVENTS(DHYANA_AX_PAIR)};
  return *map;
}
#undef DHYANA_AX_PAIR
#define DHYANA_AX_PAIR(name, str) {str, DHYANA_AX_##name},
const NameMap& Attributes() {
  static const NameMap* map = new NameMap{
      DHYANA_AX_INTS(DHYANA_AX_PAIR) DHYANA_AX_STRINGS(DHYANA_AX_PAIR)
          DHYANA_AX_FLOATS(DHYANA_AX_PAIR) DHYANA_AX_LISTS(DHYANA_AX_PAIR)};
  return *map;
}
#undef DHYANA_AX_PAIR

int Find(const NameMap& aMap, const std::string& aName) {
  auto it = aMap.find(aName);
  return it == aMap.end() ? 0 : it->second;
}

// The 1-based place of aWord in a comma-separated list, or 0.
int PlaceIn(const char* aList, const std::string& aWord) {
  int place = 1;
  for (const char* p = aList;; ++place) {
    const char* end = strchrnul(p, ',');
    if (size_t(end - p) == aWord.size() && !memcmp(p, aWord.data(), end - p)) {
      return place;
    }
    if (!*end) return 0;
    p = end + 1;
  }
}

const char* ValuesOf(int aKey) {
  switch (aKey) {
    case DHYANA_AX_CHECKED_STATE: return DHYANA_AX_VALUES_CHECKED;
    case DHYANA_AX_RESTRICTION: return DHYANA_AX_VALUES_RESTRICTION;
    case DHYANA_AX_INVALID_STATE: return DHYANA_AX_VALUES_INVALID;
    case DHYANA_AX_ARIA_CURRENT_STATE: return DHYANA_AX_VALUES_CURRENT;
    case DHYANA_AX_DEFAULT_ACTION_VERB: return DHYANA_AX_VALUES_ACTION;
    case DHYANA_AX_TEXT_DIRECTION: return DHYANA_AX_VALUES_DIRECTION;
    case DHYANA_AX_NAME_FROM: return DHYANA_AX_VALUES_NAME_FROM;
    default: return nullptr;
  }
}

template <typename T>
void Put(std::string& aOut, T aValue) {
  aOut.append(reinterpret_cast<const char*>(&aValue), sizeof aValue);
}

void PutStr(std::string& aOut, const std::string& aStr) {
  size_t n = std::min<size_t>(aStr.size(), DHYANA_AX_MAX_STRING);
  // Don't cut a character in half.
  while (n < aStr.size() && n > 0 && (uint8_t(aStr[n]) & 0xC0) == 0x80) --n;
  Put(aOut, uint32_t(n));
  aOut.append(aStr, 0, n);
}

void PutInts(std::string& aOut, CefRefPtr<CefListValue> aList) {
  size_t n = aList ? aList->GetSize() : 0;
  Put(aOut, uint32_t(n));
  for (size_t i = 0; i < n; ++i) Put(aOut, int32_t(aList->GetInt(i)));
}

int32_t IntOr(CefRefPtr<CefDictionaryValue> aDict, const char* aKey, int aElse) {
  return aDict->HasKey(aKey) ? aDict->GetInt(aKey) : aElse;
}

std::string StrOf(CefRefPtr<CefDictionaryValue> aDict, const char* aKey) {
  return aDict->GetString(aKey).ToString();
}

CefRefPtr<CefDictionaryValue> NewDict() { return CefDictionaryValue::Create(); }

// Offsets in accessible text count rendered characters, where runs of white
// space are one space (or none). toDom() walks both texts to find the offset
// in the DOM text node.
constexpr char kSelectionScript[] = R"JS(function(endNode, start, end, startText, endText) {
  if (this === endNode && typeof this.setSelectionRange == "function") {
    this.focus();
    this.setSelectionRange(Math.min(start, end), Math.max(start, end),
                           end < start ? "backward" : "forward");
    return;
  }
  const toDom = (node, text, offset) => {
    if (node.nodeType != Node.TEXT_NODE) {
      return Math.min(offset, node.childNodes.length);
    }
    const raw = node.data;
    const space = c => /\s/.test(c);
    let i = 0;
    for (let j = 0; i < raw.length; ++i) {
      const same = raw[i] == text[j] || (space(raw[i]) && space(text[j] || ""));
      if (!same && space(raw[i])) {
        continue;
      }
      if (j == offset) {
        break;
      }
      ++j;
    }
    return i;
  };
  getSelection().setBaseAndExtent(this, toDom(this, startText, start),
                                  endNode, toDom(endNode, endText, end));
})JS";

constexpr char kClickScript[] = R"JS(function() {
  const el = this.nodeType == Node.ELEMENT_NODE ? this : this.parentElement;
  if (!el) {
    return;
  }
  const tag = el.localName;
  if (tag == "option" && el.closest("select")) {
    const select = el.closest("select");
    if (select.multiple) {
      el.selected = !el.selected;
    } else {
      select.value = el.value;
      el.selected = true;
    }
    select.dispatchEvent(new Event("input", { bubbles: true }));
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return;
  }
  el.focus({ preventScroll: true });
  if (tag == "select" && el.showPicker) {
    el.showPicker();
    return;
  }
  if (typeof el.click == "function") {
    el.click();
  } else {
    el.dispatchEvent(new MouseEvent("click",
      { bubbles: true, cancelable: true, composed: true, view: window }));
  }
})JS";

constexpr char kScrollScript[] = R"JS(function(block) {
  const el = this.nodeType == Node.ELEMENT_NODE ? this : this.parentElement;
  el?.scrollIntoView({ block, inline: "nearest", behavior: "instant" });
})JS";

constexpr char kValueScript[] = R"JS(function(value) {
  const el = this.nodeType == Node.ELEMENT_NODE ? this : this.parentElement;
  if (!el || el.disabled || el.readOnly) {
    return;
  }
  el.focus();
  if (el.isContentEditable) {
    getSelection().selectAllChildren(el);
    document.execCommand("insertText", false, value);
    return;
  }
  // The prototype's setter: frameworks shadow "value" on the element.
  let proto = Object.getPrototypeOf(el);
  let set;
  while (proto && !(set = Object.getOwnPropertyDescriptor(proto, "value")?.set)) {
    proto = Object.getPrototypeOf(proto);
  }
  if (!set) {
    return;
  }
  set.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
})JS";

}  // namespace

// --- On and off

void HostAccessibility::Enable(CefRefPtr<CefBrowser> aBrowser,
                               uint32_t aViewId) {
  if (!aBrowser || mBrowser) return;
  mBrowser = aBrowser;
  mViewId = aViewId;
  aBrowser->GetHost()->SetAccessibilityState(STATE_ENABLED);
}

void HostAccessibility::Disable() {
  if (!mBrowser) return;
  CefRefPtr<CefBrowser> browser = mBrowser;
  mBrowser = nullptr;
  mTrees.clear();
  mOut.clear();
  mJobs.clear();
  mSessions.clear();
  mDevTools = nullptr;  // unregisters
  browser->GetHost()->SetAccessibilityState(STATE_DISABLED);
}

// --- Trees

uint32_t HostAccessibility::TreeNumber(const std::string& aId) {
  if (aId.empty()) return 0;
  auto it = mTrees.find(aId);
  if (it != mTrees.end()) return it->second.number;
  // Frames come and go; a tree dropped here that is still alive gets a new
  // number and is missing from Gecko's copy until the page changes it.
  if (mTrees.size() >= 4 * DHYANA_AX_MAX_TREES) mTrees.clear();
  mTrees[aId] = Tree{mNextTree, {}};
  return mNextTree++;
}

void HostAccessibility::WriteTreeData(uint32_t aTree, Dict aData) {
  mOut.push_back(char(DHYANA_AX_TREE));
  Put(mOut, aTree);
  Put(mOut, TreeNumber(StrOf(aData, "parent_tree_id")));
  Put(mOut, TreeNumber(StrOf(aData, "focused_tree_id")));
  mOut.push_back(char(aData->GetBool("loaded")));
  Put(mOut, IntOr(aData, "focus_id", 0));
  Put(mOut, IntOr(aData, "sel_anchor_object_id", 0));
  Put(mOut, IntOr(aData, "sel_anchor_offset", 0));
  Put(mOut, IntOr(aData, "sel_focus_object_id", 0));
  Put(mOut, IntOr(aData, "sel_focus_offset", 0));
  PutStr(mOut, StrOf(aData, "url"));
  PutStr(mOut, StrOf(aData, "title"));
  PutStr(mOut, StrOf(aData, "mimetype"));
}

void HostAccessibility::WriteBounds(int32_t aContainer, Dict aRect,
                                    const std::string& aTransform) {
  Put(mOut, aContainer);
  for (const char* key : {"x", "y", "width", "height"}) {
    Put(mOut, float(aRect ? aRect->GetDouble(key) : 0));
  }
  // gfx::Transform::ToString: four rows of four.
  double m[16];
  bool has =
      !aTransform.empty() &&
      sscanf(aTransform.c_str(),
             "[ %lg %lg %lg %lg %lg %lg %lg %lg %lg %lg %lg %lg %lg %lg %lg %lg",
             &m[0], &m[1], &m[2], &m[3], &m[4], &m[5], &m[6], &m[7], &m[8],
             &m[9], &m[10], &m[11], &m[12], &m[13], &m[14], &m[15]) == 16;
  mOut.push_back(char(has));
  if (has) {
    for (int i : {0, 4, 1, 5, 3, 7}) Put(mOut, float(m[i]));
  }
}

void HostAccessibility::WriteAttributes(Dict aAttributes) {
  size_t countAt = mOut.size();
  mOut.push_back(0);
  CefDictionaryValue::KeyList keys;
  if (aAttributes) aAttributes->GetKeys(keys);
  uint8_t count = 0;
  for (const CefString& key : keys) {
    std::string name = key.ToString();
    int id = Find(Attributes(), name);
    int childTree = 0;
    if (!id && name == "childTreeId") {
      childTree = int(TreeNumber(aAttributes->GetString(key).ToString()));
      id = DHYANA_AX_CHILD_TREE;
    }
    if (!id || count == 255) continue;
    if (id < DHYANA_AX_FIRST_STRING) {
      int32_t value = childTree;
      if (!childTree) {
        switch (aAttributes->GetType(key)) {
          case VTYPE_INT: value = aAttributes->GetInt(key); break;
          case VTYPE_BOOL: value = aAttributes->GetBool(key); break;
          case VTYPE_STRING:
            if (const char* values = ValuesOf(id)) {
              value = PlaceIn(values, aAttributes->GetString(key).ToString());
            }
            break;
          default: break;
        }
      }
      if (!value) continue;  // absent reads as 0
      mOut.push_back(char(id));
      Put(mOut, value);
    } else if (id < DHYANA_AX_FIRST_FLOAT) {
      mOut.push_back(char(id));
      PutStr(mOut, aAttributes->GetString(key).ToString());
    } else if (id < DHYANA_AX_FIRST_LIST) {
      mOut.push_back(char(id));
      Put(mOut, float(aAttributes->GetDouble(key)));
    } else {
      mOut.push_back(char(id));
      PutInts(mOut, aAttributes->GetList(key));
    }
    ++count;
  }
  mOut[countAt] = char(count);
}

void HostAccessibility::WriteNode(Dict aNode) {
  Put(mOut, int32_t(aNode->GetInt("id")));
  mOut.push_back(char(Find(Roles(), StrOf(aNode, "role"))));
  // CEF walks past the last state and repeats some: a set, not a list.
  uint32_t states = 0;
  if (CefRefPtr<CefListValue> list = aNode->GetList("state")) {
    for (size_t i = 0; i < list->GetSize(); ++i) {
      auto it = States().find(list->GetString(i).ToString());
      if (it != States().end()) states |= 1u << it->second;
    }
  }
  Put(mOut, states);
  WriteBounds(IntOr(aNode, "offset_container_id", 0),
              aNode->GetDictionary("location"), StrOf(aNode, "transform"));
  PutInts(mOut, aNode->GetList("child_ids"));
  WriteAttributes(aNode->GetDictionary("attributes"));
}

void HostAccessibility::OnAccessibilityTreeChange(CefRefPtr<CefValue> aValue) {
  if (!mBrowser || !aValue || aValue->GetType() != VTYPE_DICTIONARY) return;
  Dict details = aValue->GetDictionary();
  std::string treeId = StrOf(details, "ax_tree_id");
  uint32_t tree = TreeNumber(treeId);
  if (!tree) return;
  if (CefRefPtr<CefListValue> updates = details->GetList("updates")) {
    for (size_t i = 0; i < updates->GetSize(); ++i) {
      Dict update = updates->GetDictionary(i);
      if (!update) continue;
      if (Dict data = update->GetDictionary("tree_data")) {
        WriteTreeData(tree, data);
        mTrees[treeId] = Tree{tree, StrOf(data, "url")};
      }
      CefRefPtr<CefListValue> nodes = update->GetList("nodes");
      mOut.push_back(char(DHYANA_AX_NODES));
      Put(mOut, tree);
      Put(mOut, IntOr(update, "node_id_to_clear", 0));
      Put(mOut, IntOr(update, "root_id", 0));
      size_t countAt = mOut.size();
      uint32_t count = 0;
      Put(mOut, count);
      for (size_t n = 0; nodes && n < nodes->GetSize(); ++n) {
        Dict node = nodes->GetDictionary(n);
        if (!node || !node->HasKey("id")) continue;
        WriteNode(node);
        ++count;
      }
      memcpy(&mOut[countAt], &count, sizeof count);
    }
  }
  if (CefRefPtr<CefListValue> events = details->GetList("events")) {
    for (size_t i = 0; i < events->GetSize(); ++i) {
      Dict event = events->GetDictionary(i);
      int type = event ? Find(Events(), StrOf(event, "event_type")) : 0;
      if (!type) continue;
      mOut.push_back(char(DHYANA_AX_EVENT));
      Put(mOut, tree);
      mOut.push_back(char(type));
      Put(mOut, IntOr(event, "id", 0));
    }
  }
  Flush();
}

void HostAccessibility::OnAccessibilityLocationChange(
    CefRefPtr<CefValue> aValue) {
  if (!mBrowser || !aValue || aValue->GetType() != VTYPE_LIST) return;
  CefRefPtr<CefListValue> changes = aValue->GetList();
  for (size_t i = 0; i < changes->GetSize(); ++i) {
    Dict change = changes->GetDictionary(i);
    if (!change || !change->HasKey("id")) continue;
    uint32_t tree = TreeNumber(StrOf(change, "ax_tree_id"));
    if (!tree) continue;
    if (change->HasKey("scroll_x")) {  // patches/cef-accessibility.diff
      mOut.push_back(char(DHYANA_AX_SCROLL_OFFSET));
      Put(mOut, tree);
      Put(mOut, int32_t(change->GetInt("id")));
      Put(mOut, int32_t(change->GetInt("scroll_x")));
      Put(mOut, int32_t(change->GetInt("scroll_y")));
      continue;
    }
    Dict location = change->GetDictionary("new_location");
    if (!location) continue;
    mOut.push_back(char(DHYANA_AX_LOCATION));
    Put(mOut, tree);
    Put(mOut, int32_t(change->GetInt("id")));
    WriteBounds(IntOr(location, "offset_container_id", 0),
                location->GetDictionary("bounds"), StrOf(location, "transform"));
  }
  Flush();
}

void HostAccessibility::OnScroll(double aX, double aY) {
  if (!mBrowser) return;
  mOut.push_back(char(DHYANA_AX_SCROLL));
  Put(mOut, float(aX));
  Put(mOut, float(aY));
  Flush();
}

void HostAccessibility::Flush() {
  if (mOut.empty()) return;
  if (mOut.size() > DHYANA_AX_MAX_STREAM) {
    // Better no accessibility on this page than a wrong or endless one.
    Log(0, "view %u: accessibility update of %zu bytes dropped", mViewId,
        mOut.size());
    mOut.clear();
    return;
  }
  Log(1, "view %u: accessibility update, %zu bytes", mViewId, mOut.size());
  for (size_t at = 0; at < mOut.size();) {
    Msg msg(DHYANA_MSG_A11Y_UPDATE, mViewId);
    size_t n = std::min<size_t>(
        mOut.size() - at, msg.Room() - uint32_t(sizeof(DhyanaA11yUpdate)));
    msg.Struct(DhyanaA11yUpdate{
        (at ? 0 : DHYANA_A11Y_FIRST) |
        (at + n == mOut.size() ? DHYANA_A11Y_LAST : 0)});
    msg.Bytes(mOut.data() + at, uint32_t(n));
    msg.Send();
    at += n;
  }
  mOut.clear();
  if (mOut.capacity() > 1024 * 1024) mOut.shrink_to_fit();
}

// --- Actions
//
// CEF has no call to act on an accessibility node, so actions go through the
// DevTools protocol. It attaches with the first action, inside this process:
// no port is opened.

void HostAccessibility::Connect() {
  if (mDevTools) return;
  mDevTools = mBrowser->GetHost()->AddDevToolsMessageObserver(this);
  // Frames in other processes have sessions of their own.
  Dict params = NewDict();
  params->SetBool("autoAttach", true);
  params->SetBool("waitForDebuggerOnStart", false);
  params->SetBool("flatten", true);
  Call("Target.setAutoAttach", "", params);
}

int HostAccessibility::Call(const char* aMethod, const std::string& aSession,
                            Dict aParams) {
  int id = kFirstMessage + mNextMessage++;
  Dict message = NewDict();
  message->SetInt("id", id);
  message->SetString("method", aMethod);
  if (!aSession.empty()) message->SetString("sessionId", aSession);
  message->SetDictionary("params", aParams);
  CefRefPtr<CefValue> value = CefValue::Create();
  value->SetDictionary(message);
  std::string json = CefWriteJSON(value, JSON_WRITER_DEFAULT).ToString();
  mBrowser->GetHost()->SendDevToolsMessage(json.data(), json.size());
  return id;
}

void HostAccessibility::Action(const DhyanaA11yAction& aAction,
                               const std::string& aText,
                               const std::string& aEndText) {
  if (!mBrowser || aAction.node <= 0 || mJobs.size() > 64) return;
  if (aAction.action == DHYANA_A11Y_SET_SELECTION && aAction.endNode <= 0) return;
  auto tree = std::find_if(mTrees.begin(), mTrees.end(), [&](const auto& t) {
    return t.second.number == aAction.tree;
  });
  if (tree == mTrees.end()) return;
  bool first = !mDevTools;
  Connect();
  Job job{aAction, aText, aEndText, {}};
  mJobs.push_back(std::move(job));
  // The first action waits for the answer to setAutoAttach, which comes
  // after the events that announce the existing frames.
  if (!first && mJobs.size() == 1) StartJob(mJobs.front());
}

void HostAccessibility::StartJob(Job& aJob) {
  if (aJob.sessions.empty()) {
    // DOM node ids are per process, so ask the frame's own session first.
    std::string url;
    for (const auto& [id, tree] : mTrees) {
      if (tree.number == aJob.action.tree) url = tree.url;
    }
    for (const auto& [session, sessionUrl] : mSessions) {
      if (sessionUrl == url) aJob.sessions.push_back(session);
    }
    aJob.sessions.push_back("");
  }
  aJob.step = 0;
  Dict params = NewDict();
  params->SetInt("backendNodeId", aJob.action.node);
  const std::string& session = aJob.sessions[aJob.session];
  switch (aJob.action.action) {
    case DHYANA_A11Y_FOCUS:
      aJob.messageId = Call("DOM.focus", session, params);
      break;
    case DHYANA_A11Y_SCROLL_INTO_VIEW:
      if (aJob.action.start == 0) {
        aJob.messageId = Call("DOM.scrollIntoViewIfNeeded", session, params);
        break;
      }
      [[fallthrough]];
    default:
      params->SetString("objectGroup", "dhyana-a11y");
      aJob.messageId = Call("DOM.resolveNode", session, params);
      break;
  }
}

void HostAccessibility::JobAnswer(Job& aJob, bool aOk, Dict aResult) {
  const std::string session = aJob.sessions[aJob.session];
  if (!aOk) {
    if (aJob.step == 0 && ++aJob.session < aJob.sessions.size()) {
      StartJob(aJob);
      return;
    }
    Log(1, "view %u: accessibility action %u failed", mViewId,
        aJob.action.action);
    NextJob();
    return;
  }
  bool resolves = aJob.action.action == DHYANA_A11Y_DEFAULT_ACTION ||
                  aJob.action.action == DHYANA_A11Y_SET_VALUE ||
                  aJob.action.action == DHYANA_A11Y_SET_SELECTION ||
                  (aJob.action.action == DHYANA_A11Y_SCROLL_INTO_VIEW &&
                   aJob.action.start != 0);
  int lastStep = !resolves ? 0
                 : aJob.action.action == DHYANA_A11Y_SET_SELECTION ? 2
                                                                   : 1;
  if (aJob.step >= lastStep) {
    if (resolves) {
      Dict params = NewDict();
      params->SetString("objectGroup", "dhyana-a11y");
      Call("Runtime.releaseObjectGroup", session, params);
    }
    NextJob();
    return;
  }

  Dict object = aResult ? aResult->GetDictionary("object") : nullptr;
  std::string objectId = object ? StrOf(object, "objectId") : "";
  if (objectId.empty()) {
    NextJob();
    return;
  }
  if (aJob.step == 0) aJob.object = objectId;
  ++aJob.step;
  Dict params = NewDict();
  if (aJob.step < lastStep) {  // the selection's other end
    params->SetInt("backendNodeId", aJob.action.endNode);
    params->SetString("objectGroup", "dhyana-a11y");
    aJob.messageId = Call("DOM.resolveNode", session, params);
    return;
  }
  CefRefPtr<CefListValue> args = CefListValue::Create();
  auto add = [&](auto aSet) {
    Dict arg = NewDict();
    aSet(arg);
    args->SetDictionary(args->GetSize(), arg);
  };
  auto addStr = [&](const std::string& s) {
    add([&](Dict d) { d->SetString("value", s); });
  };
  const char* script = kClickScript;
  switch (aJob.action.action) {
    case DHYANA_A11Y_SCROLL_INTO_VIEW:
      script = kScrollScript;
      addStr(aJob.action.start == 1 ? "start" : "end");
      break;
    case DHYANA_A11Y_SET_VALUE:
      script = kValueScript;
      addStr(aJob.text);
      break;
    case DHYANA_A11Y_SET_SELECTION:
      script = kSelectionScript;
      add([&](Dict d) { d->SetString("objectId", objectId); });
      add([&](Dict d) { d->SetInt("value", aJob.action.start); });
      add([&](Dict d) { d->SetInt("value", aJob.action.end); });
      addStr(aJob.text);
      addStr(aJob.endText);
      break;
    default:
      break;
  }
  params->SetString("objectId", aJob.object);
  params->SetString("functionDeclaration", script);
  params->SetList("arguments", args);
  params->SetBool("userGesture", true);
  params->SetBool("silent", true);
  aJob.messageId = Call("Runtime.callFunctionOn", session, params);
}

void HostAccessibility::NextJob() {
  if (!mJobs.empty()) mJobs.pop_front();
  if (!mJobs.empty()) StartJob(mJobs.front());
}

bool HostAccessibility::OnDevToolsMessage(CefRefPtr<CefBrowser>,
                                          const void* aMessage, size_t aSize) {
  if (!mBrowser) return false;
  CefRefPtr<CefValue> value =
      CefParseJSON(aMessage, aSize, JSON_PARSER_RFC);
  if (!value || value->GetType() != VTYPE_DICTIONARY) return false;
  Dict message = value->GetDictionary();
  if (!message->HasKey("id")) {
    std::string method = StrOf(message, "method");
    Dict params = message->GetDictionary("params");
    if (!params) return false;
    if (method == "Target.attachedToTarget") {
      Dict info = params->GetDictionary("targetInfo");
      std::string session = StrOf(params, "sessionId");
      mSessions[session] = info ? StrOf(info, "url") : "";
    } else if (method == "Target.detachedFromTarget") {
      mSessions.erase(StrOf(params, "sessionId"));
    }
    return false;
  }
  int id = message->GetInt("id");
  if (id < kFirstMessage) return false;
  if (id == kFirstMessage) {  // setAutoAttach
    if (!mJobs.empty()) StartJob(mJobs.front());
  } else if (!mJobs.empty() && mJobs.front().messageId == id) {
    JobAnswer(mJobs.front(), !message->HasKey("error"),
              message->GetDictionary("result"));
  }
  return true;
}

void HostAccessibility::OnDevToolsAgentDetached(CefRefPtr<CefBrowser>) {
  // Answers still due won't come. The next action attaches again.
  mSessions.clear();
  mJobs.clear();
  mNextMessage = 0;
  mDevTools = nullptr;
}

}  // namespace dhyana
