/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "HostExtensions.h"

#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include <map>
#include <optional>
#include <set>
#include <vector>

#include "HostCommon.h"
#include "HostPolicy.h"
#include "HostView.h"
#include "include/base/cef_callback.h"
#include "include/cef_api_hash.h"
#include "include/cef_parser.h"
#include "include/cef_task.h"
#include "include/wrapper/cef_closure_task.h"

namespace dhyana {

namespace {

constexpr char kStoreUpdateUrl[] =
    "https://clients2.google.com/service/update2/crx";

// These would let an extension undo Zen's proxy and privacy settings, or talk
// to programs outside the browser. One that requires them isn't installed.
constexpr const char* kBlockedPermissions[] = {
    "contentSettings", "nativeMessaging", "privacy", "proxy"};

bool gOn = false;  // decided once, before Chromium starts

std::string PolicyDir() { return gConfig.rootCache + "/extension-policy"; }

bool IsExtensionId(const std::string& aId) {
  return aId.size() == 32 &&
         aId.find_first_not_of("abcdefghijklmnop") == std::string::npos;
}

UIDict ParseDict(const std::string& aText) {
  CefRefPtr<CefValue> value =
      CefParseJSON(aText.data(), aText.size(), JSON_PARSER_RFC);
  return value && value->GetType() == VTYPE_DICTIONARY ? value->GetDictionary()
                                                       : nullptr;
}

std::string ToJSON(UIDict aDict) {
  CefRefPtr<CefValue> value = CefValue::Create();
  value->SetDictionary(aDict);
  return CefWriteJSON(value, JSON_WRITER_DEFAULT).ToString();
}

// What Gecko wants, by extension id.
struct Wanted {
  bool enabled = false;
  bool isPrivate = false;
  // Permissions the user agreed to. Without a value nobody asked them yet,
  // which isn't the same as an extension that wants none.
  std::optional<std::set<std::string>> approved;
  std::string updateUrl = kStoreUpdateUrl;
};
HOST_GLOBAL std::map<std::string, Wanted> gWanted;

void ReadWanted() {
  gWanted.clear();
  UIDict all = ParseDict(PolicyValue("extensions"));
  if (!all) return;
  CefDictionaryValue::KeyList ids;
  all->GetKeys(ids);
  for (const CefString& id : ids) {
    UIDict item = all->GetDictionary(id);
    if (!item || !IsExtensionId(id)) {
      Log(0, "extensions: bad entry %s", id.ToString().c_str());
      continue;
    }
    Wanted w;
    w.enabled = item->GetBool("enabled");
    w.isPrivate = item->GetBool("private");
    if (CefRefPtr<CefListValue> approved = item->GetList("approved")) {
      w.approved.emplace();
      for (size_t i = 0; i < approved->GetSize(); ++i) {
        w.approved->insert(approved->GetString(i));
      }
    }
#ifndef MOZILLA_OFFICIAL
    // The tests' own store, not in release builds. Only with this switch in the environment, and
    // only on this machine: elsewhere every package comes from Google's store,
    // which signs it.
    std::string test = item->GetString("testUpdateUrl");
    if (!test.empty() && getenv("DHYANA_CEF_HOST_TEST_EXTENSIONS") &&
        test.compare(0, 17, "http://127.0.0.1:") == 0) {
      w.updateUrl = test;
    }
#endif
    gWanted[id] = std::move(w);
  }
}

// Chromium installs and removes extensions to match this file, and watches it.
bool WritePolicyFile() {
  std::string dir = PolicyDir(), managed = dir + "/managed",
              path = managed + "/extensions.json", tmp = path + ".tmp";
  mkdir(dir.c_str(), 0700);
  mkdir(managed.c_str(), 0700);
  UIDict settings = CefDictionaryValue::Create();
  for (auto& [id, w] : gWanted) {
    UIDict item = CefDictionaryValue::Create();
    // Not force_installed: that would also give an extension every permission
    // it asks for, now or in an update.
    item->SetString("installation_mode", "normal_installed");
    item->SetString("update_url", w.updateUrl);
    if (w.updateUrl != kStoreUpdateUrl) {
      item->SetBool("override_update_url", true);  // for updates too
    }
    CefRefPtr<CefListValue> blocked = CefListValue::Create();
    for (const char* name : kBlockedPermissions) {
      blocked->SetString(blocked->GetSize(), name);
    }
    item->SetList("blocked_permissions", blocked);
    settings->SetDictionary(id, item);
  }
  UIDict policy = CefDictionaryValue::Create();
  policy->SetDictionary("ExtensionSettings", settings);
  std::string text = ToJSON(policy);
  FILE* f = fopen(tmp.c_str(), "we");
  bool ok = f && fwrite(text.data(), 1, text.size(), f) == text.size();
  if (f && fclose(f) != 0) ok = false;
  if (!ok || rename(tmp.c_str(), path.c_str()) != 0) {
    Log(0, "extensions: could not write %s", path.c_str());
    return false;
  }
  return true;
}

#ifdef CEF_HAS_EXTENSION_HANDLER

struct TabInfo {
  int windowId = -1, index = -1;
  bool active = false, pinned = false;
};
HOST_GLOBAL std::map<int, TabInfo> gTabs;  // by browser id
int gFocusedWindow = -1;
// Commands that came before the view's browser, by view id.
HOST_GLOBAL std::map<uint32_t, UIDict> gEarlyTabs;

// Each context Gecko opened a view in. The private ones share the extensions
// of the normal ones, but have their own tabs.
struct Watched {
  CefRefPtr<CefRequestContext> context;
  CefRefPtr<CefExtensionManager> manager;
  uint32_t id;
  bool isPrivate;
};
HOST_GLOBAL std::vector<Watched> gContexts;

Watched* FindWatched(CefRefPtr<CefRequestContext> aContext) {
  for (Watched& w : gContexts) {
    if (aContext && w.context->IsSame(aContext)) return &w;
  }
  return nullptr;
}

// tabs.create waiting for Gecko's answer, and then for the view's browser.
struct NewTab {
  CefRefPtr<CefExtensionTabCallback> callback;
  uint32_t viewId = 0;
};
HOST_GLOBAL std::map<int, NewTab> gNewTabs;
int gNextRequest = 0;

// The last button state sent for a tab, by browser and extension.
HOST_GLOBAL std::map<std::pair<int, std::string>, std::string> gSentActions;

void SendAction(HostView* aView, const std::string& aId) {
  CefRefPtr<CefBrowser> browser = aView->Browser();
  Watched* w = browser ? FindWatched(aView->Context()) : nullptr;
  if (!w || !gTabs.count(browser->GetIdentifier())) return;
  UIDict body = w->manager->GetAction(aId, browser);
  if (!body) return;
  body->SetString("id", aId);
  std::string& sent = gSentActions[{browser->GetIdentifier(), aId}];
  std::string text = ToJSON(body);
  if (sent == text) return;
  sent = text;
  SendUI(aView->Id(), "extensionAction", body);
}

// Changes come in bursts (an icon for each size, a badge for each request).
HOST_GLOBAL std::set<std::pair<int, std::string>>
    gDirtyActions;  // browser id, 0 for all

void SendDirtyActions() {
  auto dirty = std::move(gDirtyActions);
  gDirtyActions.clear();
  ForEachView([&](HostView* view) {
    if (!view->Browser()) return;
    for (auto& [browser, id] : dirty) {
      if (!browser || browser == view->Browser()->GetIdentifier()) {
        SendAction(view, id);
      }
    }
  });
}

void ActionChanged(int aBrowserId, const std::string& aId) {
  if (gDirtyActions.empty()) {
    CefPostDelayedTask(TID_UI, base::BindOnce(&SendDirtyActions), 50);
  }
  gDirtyActions.insert({aBrowserId, aId});
}

// The icon as a data URL. The file is from the package, which Chromium
// checked; the size only keeps the message small.
std::string IconUrl(const std::string& aFolder, const std::string& aIcon) {
  if (aIcon.empty() || aIcon.find("..") != std::string::npos) return "";
  size_t dot = aIcon.rfind('.');
  std::string type = dot == std::string::npos ? "" : aIcon.substr(dot + 1);
  if (type != "png" && type != "webp" && type != "jpg") return "";
  FILE* f = fopen((aFolder + "/" + aIcon).c_str(), "re");
  if (!f) return "";
  std::vector<char> data(256 * 1024);
  data.resize(fread(data.data(), 1, data.size(), f));
  bool whole = feof(f) != 0;
  fclose(f);
  if (!whole || data.empty()) return "";
  return "data:image/" + (type == "jpg" ? "jpeg" : type) + ";base64," +
         CefBase64Encode(data.data(), data.size()).ToString();
}

// Whether its pages may run in a private context. Others only see private tabs
// from the normal one ("spanning", the default).
bool IsSplit(const std::string& aFolder) {
  FILE* f = fopen((aFolder + "/manifest.json").c_str(), "re");
  if (!f) return false;
  std::string text(1024 * 1024, 0);
  text.resize(fread(text.data(), 1, text.size(), f));
  fclose(f);
  CefRefPtr<CefValue> value = CefParseJSON(
      text.data(), text.size(), JSON_PARSER_ALLOW_TRAILING_COMMAS);
  return value && value->GetType() == VTYPE_DICTIONARY &&
         value->GetDictionary()->GetString("incognito") == "split";
}

// Brings an extension to the state Gecko wants, and tells Gecko.
void SyncExtension(const Watched& aWatched, const std::string& aId) {
  UIDict state = aWatched.manager->GetExtension(aId);
  UIDict body = CefDictionaryValue::Create();
  body->SetInt("userContextId", int(aWatched.id));
  body->SetString("id", aId);
  if (!state) {
    SendUI(0, "extensionRemoved", body);
    return;
  }
  auto wanted = gWanted.find(aId);
  if (wanted == gWanted.end()) {
    // Chromium removes it once it has read the policy file.
    aWatched.manager->SetEnabled(aId, false);
    return;
  }
  const Wanted& w = wanted->second;
  aWatched.manager->SetPrivateAllowed(aId, w.isPrivate);
  // Off first, so that it never runs between the two.
  if (!w.enabled) aWatched.manager->SetEnabled(aId, false);
  // Chromium asks for this itself. Should it ever forget to, nobody was asked,
  // so it doesn't run.
  bool unasked = !w.approved && !state->GetBool("needsApproval");
  if (unasked) aWatched.manager->SetEnabled(aId, false);
  if (state->GetBool("needsApproval")) {
    bool approved = w.approved.has_value();
    CefRefPtr<CefListValue> asked = state->GetList("permissions");
    for (size_t i = 0; asked && i < asked->GetSize(); ++i) {
      approved = approved && w.approved->count(asked->GetString(i));
    }
    if (approved) {
      Log(1, "extensions: %s has the user's approval", aId.c_str());
      aWatched.manager->GrantPermissions(aId);
    }
  }
  if (w.enabled && !unasked) aWatched.manager->SetEnabled(aId, true);
  state = aWatched.manager->GetExtension(aId);
  if (!state) return;
  for (const char* key : {"name", "version", "description", "optionsUrl"}) {
    body->SetString(key, state->GetString(key));
  }
  for (const char* key :
       {"enabled", "needsApproval", "blockedByPolicy", "privateAllowed"}) {
    body->SetBool(key, state->GetBool(key));
  }
  if (unasked) body->SetBool("needsApproval", true);
  for (const char* key : {"permissions", "warnings"}) {
    if (CefRefPtr<CefListValue> list = state->GetList(key)) {
      body->SetList(key, list->Copy());
    }
  }
  body->SetString("icon",
                  IconUrl(state->GetString("path"), state->GetString("icon")));
  SendUI(0, "extension", body);
  ActionChanged(0, aId);
}

void SyncAll(const Watched& aWatched) {
  if (aWatched.isPrivate) return;  // the same extensions as a normal context
  std::vector<CefString> ids;
  aWatched.manager->GetExtensionIds(ids);
  for (const CefString& id : ids) SyncExtension(aWatched, id);
}

class ExtensionHandler final : public CefExtensionHandler {
 public:
  UIDict GetTab(CefRefPtr<CefBrowser> aBrowser) override {
    auto it = gTabs.find(aBrowser->GetIdentifier());
    if (it == gTabs.end()) return nullptr;
    UIDict tab = CefDictionaryValue::Create();
    tab->SetInt("windowId", it->second.windowId);
    tab->SetInt("index", it->second.index);
    tab->SetBool("active", it->second.active);
    tab->SetBool("pinned", it->second.pinned);
    tab->SetBool("windowFocused", it->second.windowId == gFocusedWindow);
    return tab;
  }

  bool OnCreateTab(CefRefPtr<CefRequestContext> aContext, const CefString& aId,
                   const CefString& aUrl, bool aActive, int aWindowId,
                   CefRefPtr<CefExtensionTabCallback> aCallback) override {
    Watched* w = FindWatched(aContext);
    if (!w || !gWanted.count(aId)) return false;
    int request = ++gNextRequest;
    UIDict body = CefDictionaryValue::Create();
    body->SetInt("request", request);
    body->SetInt("userContextId", int(w->id));
    body->SetBool("isPrivate", w->isPrivate);
    body->SetString("id", aId);
    body->SetString("url", aUrl);
    body->SetBool("active", aActive);
    body->SetInt("windowId", aWindowId);
    if (!SendUI(0, "extensionCreateTab", body)) return false;
    gNewTabs[request].callback = aCallback;
    // Dropping the callback tells the extension that it failed.
    CefPostDelayedTask(
        TID_UI,
        base::BindOnce([](int aRequest) { gNewTabs.erase(aRequest); }, request),
        30000);
    return true;
  }

  void OnActivateTab(CefRefPtr<CefBrowser> aBrowser) override {
    SendToView(aBrowser, "extensionActivateTab");
  }
  void OnCloseTab(CefRefPtr<CefBrowser> aBrowser) override {
    SendToView(aBrowser, "extensionCloseTab");
  }

  void OnExtensionChanged(CefRefPtr<CefRequestContext> aContext,
                          const CefString& aId) override {
    if (Watched* w = FindWatched(aContext)) SyncExtension(*w, aId);
  }

  void OnExtensionInstallFailed(CefRefPtr<CefRequestContext> aContext,
                                const CefString& aId, int aReason) override {
    Watched* w = FindWatched(aContext);
    // It is also called for a check that finds no update.
    if (!w || w->manager->GetExtension(aId)) return;
    Log(0, "extensions: %s was not installed (reason %d)",
        aId.ToString().c_str(), aReason);
    UIDict body = CefDictionaryValue::Create();
    body->SetInt("userContextId", int(w->id));
    body->SetString("id", aId);
    body->SetInt("reason", aReason);
    SendUI(0, "extensionFailed", body);
  }

  void OnActionChanged(CefRefPtr<CefRequestContext>, const CefString& aId,
                       CefRefPtr<CefBrowser> aBrowser) override {
    ActionChanged(aBrowser ? aBrowser->GetIdentifier() : 0, aId);
  }

 private:
  static void SendToView(CefRefPtr<CefBrowser> aBrowser, const char* aType) {
    ForEachView([&](HostView* view) {
      if (view->Browser() && view->Browser()->IsSame(aBrowser)) {
        SendUI(view->Id(), aType);
      }
    });
  }

  IMPLEMENT_REFCOUNTING(ExtensionHandler);
};

void SetTab(HostView* aView, UIDict aMsg) {
  CefRefPtr<CefBrowser> browser = aView->Browser();
  if (!browser) gEarlyTabs[aView->Id()] = aMsg->Copy(false);
  Watched* w = browser ? FindWatched(aView->Context()) : nullptr;
  if (!w) return;
  bool isNew = !gTabs.count(browser->GetIdentifier());
  TabInfo& tab = gTabs[browser->GetIdentifier()];
  bool wasActive = tab.active && tab.windowId == aMsg->GetInt("windowId");
  tab.windowId = aMsg->GetInt("windowId");
  tab.index = aMsg->GetInt("index");
  tab.active = aMsg->GetBool("active");
  tab.pinned = aMsg->GetBool("pinned");
  w->manager->NotifyTab(browser, tab.active && !wasActive);
  if (isNew) {
    for (auto& [id, wanted] : gWanted) SendAction(aView, id);
  }
}

// Gecko opened a view for a tabs.create.
void TabMade(int aRequest, HostView* aView) {
  auto it = gNewTabs.find(aRequest);
  if (it == gNewTabs.end()) return;
  it->second.viewId = aView->Id();
  if (aView->Browser()) ExtensionViewCreated(aView);
}

// Chromium holds back its background work, installing included, until a page
// has loaded. Installing without a tab open needs one: an empty page nobody
// sees, for a moment.
class FirstPage final : public CefClient,
                        public CefLifeSpanHandler,
                        public CefRenderHandler {
 public:
  static void Open(CefRefPtr<CefRequestContext> aContext) {
    static bool sDone = false;
    if (sDone) return;
    sDone = true;
    CefWindowInfo info;
    info.SetAsWindowless(kNullWindowHandle);
    CountBrowser(1);
    if (!CefBrowserHost::CreateBrowser(info, new FirstPage(), "about:blank",
                                       CefBrowserSettings(), nullptr,
                                       aContext)) {
      CountBrowser(-1);
    }
  }

  CefRefPtr<CefLifeSpanHandler> GetLifeSpanHandler() override { return this; }
  CefRefPtr<CefRenderHandler> GetRenderHandler() override { return this; }
  void GetViewRect(CefRefPtr<CefBrowser>, CefRect& aRect) override {
    aRect = CefRect(0, 0, 1, 1);
  }
  void OnPaint(CefRefPtr<CefBrowser>, PaintElementType, const RectList&,
               const void*, int, int) override {}
  void OnAfterCreated(CefRefPtr<CefBrowser> aBrowser) override {
    CefPostDelayedTask(
        TID_UI,
        base::BindOnce(
            [](CefRefPtr<CefBrowser> b) { b->GetHost()->CloseBrowser(true); },
            aBrowser),
        5000);
  }
  void OnBeforeClose(CefRefPtr<CefBrowser>) override { CountBrowser(-1); }

 private:
  IMPLEMENT_REFCOUNTING(FirstPage);
};

#endif  // CEF_HAS_EXTENSION_HANDLER

}  // namespace

bool HasExtensionData() {
  return gOn || access(PolicyDir().c_str(), F_OK) == 0;
}

std::string StartExtensions() {
  gOn = kExtensionsSupported && !PolicyValue("extensions").empty();
  if (!gOn) return "";
  // CefInitialize does this too, but the JSON calls come before it.
  cef_api_hash(CEF_API_VERSION, 0);
  ReadWanted();
  gOn = WritePolicyFile();
  return gOn ? PolicyDir() : "";
}

void AppendExtensionSwitches(CefRefPtr<CefCommandLine> aCommandLine) {
  // Extensions from an earlier run stay installed, but nobody could stop them.
  if (!gOn && access(PolicyDir().c_str(), F_OK) == 0) {
    aCommandLine->AppendSwitch("disable-extensions");
  }
}

#ifdef CEF_HAS_EXTENSION_HANDLER

CefRefPtr<CefExtensionHandler> GetHostExtensionHandler() {
  return gOn ? new ExtensionHandler() : nullptr;
}

void UpdateExtensions() {
  if (!gOn) return;
  ReadWanted();
  WritePolicyFile();
  for (const Watched& w : gContexts) SyncAll(w);
}

void WatchExtensions(CefRefPtr<CefRequestContext> aContext) {
  uint32_t id = 0;
  bool isPrivate = false;
  if (!gOn || !FindContext(aContext, id, isPrivate) || FindWatched(aContext)) {
    return;
  }
  CefRefPtr<CefExtensionManager> manager =
      CefExtensionManager::GetManager(aContext);
  if (!manager) {
    Log(0, "extensions: no manager for context %u", id);
    return;
  }
  gContexts.push_back({aContext, manager, id, isPrivate});
  SyncAll(gContexts.back());
}

void UnwatchExtensions(CefRefPtr<CefRequestContext> aContext) {
  std::erase_if(gContexts, [&](const Watched& w) {
    return w.context.get() == aContext.get();
  });
}

bool ExtensionCommand(const std::string& aType, UIDict aMsg) {
  if (aType == "extensionWindow") {
    gFocusedWindow = aMsg->GetInt("windowId");
  } else if (aType == "extensionList") {
    // Chromium only installs into a context that exists, and there may be no
    // view yet. A new one reports by itself.
    if (gOn) {
      CefRefPtr<CefRequestContext> context = RequestContextFor(0, false);
      WhenReady(context, [context] { FirstPage::Open(context); });
    }
    for (const Watched& w : gContexts) SyncAll(w);
  } else if (aType == "extensionCreateTabReply") {
    gNewTabs.erase(aMsg->GetInt("request"));  // refused
  } else {
    return false;
  }
  return true;
}

bool ExtensionViewCommand(HostView* aView, const std::string& aType,
                          UIDict aMsg) {
  if (aType == "extensionTab") {
    SetTab(aView, aMsg);
  } else if (aType == "extensionClick") {
    Watched* w = FindWatched(aView->Context());
    if (!w || !aView->Browser()) return true;
    UIDict state = w->manager->GetExtension(aMsg->GetString("id"));
    UIDict body = CefDictionaryValue::Create();
    body->SetString("id", aMsg->GetString("id"));
    body->SetBool("private",
                  state && w->isPrivate && IsSplit(state->GetString("path")));
    body->SetString("popup", w->manager->RunAction(aMsg->GetString("id"),
                                                   aView->Browser()));
    SendUI(aView->Id(), "extensionClicked", body);
  } else if (aType == "extensionCreateTabReply") {
    TabMade(aMsg->GetInt("request"), aView);
  } else if (aType == "extensionPopup") {
    aView->SizeToContent(aMsg->GetInt("maxWidth"), aMsg->GetInt("maxHeight"));
  } else {
    return false;
  }
  return true;
}

void ExtensionViewCreated(HostView* aView) {
  auto early = gEarlyTabs.find(aView->Id());
  if (early != gEarlyTabs.end()) {
    UIDict tab = early->second;
    gEarlyTabs.erase(early);
    SetTab(aView, tab);
  }
  for (auto it = gNewTabs.begin(); it != gNewTabs.end(); ++it) {
    if (it->second.viewId && it->second.viewId == aView->Id()) {
      CefRefPtr<CefExtensionTabCallback> callback = it->second.callback;
      gNewTabs.erase(it);
      callback->Continue(aView->Browser());
      return;
    }
  }
}

void ExtensionViewClosed(int aBrowserId) {
  gTabs.erase(aBrowserId);
  for (auto it = gSentActions.begin(); it != gSentActions.end();) {
    it = it->first.first == aBrowserId ? gSentActions.erase(it) : std::next(it);
  }
}

#else

void UpdateExtensions() {}
void WatchExtensions(CefRefPtr<CefRequestContext>) {}
void UnwatchExtensions(CefRefPtr<CefRequestContext>) {}
bool ExtensionCommand(const std::string&, UIDict) { return false; }
bool ExtensionViewCommand(HostView*, const std::string&, UIDict) {
  return false;
}
void ExtensionViewCreated(HostView*) {}
void ExtensionViewClosed(int) {}

#endif

}  // namespace dhyana
