/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

#include "HostPolicy.h"

#include <stdlib.h>

#include "HostCommon.h"
#include "HostSpelling.h"
#include "HostTrackers.h"
#include "include/cef_values.h"

namespace dhyana {

namespace {

HOST_GLOBAL std::string gPolicy;

struct Pref {
  std::string name;
  CefRefPtr<CefValue> value;
  bool required = true;  // one of Zen's settings, not a fixed default
};

CefRefPtr<CefValue> Bool(bool aValue) {
  CefRefPtr<CefValue> v = CefValue::Create();
  v->SetBool(aValue);
  return v;
}
CefRefPtr<CefValue> Int(int aValue) {
  CefRefPtr<CefValue> v = CefValue::Create();
  v->SetInt(aValue);
  return v;
}
CefRefPtr<CefValue> Str(const std::string& aValue) {
  CefRefPtr<CefValue> v = CefValue::Create();
  v->SetString(aValue);
  return v;
}

std::string Get(const char* aKey, const char* aDefault) {
  std::string v = TextValue(gPolicy, aKey);
  return v.empty() ? aDefault : v;
}

// The private-window value of a key, falling back to the normal one.
std::string Get(const char* aKey, bool aPrivate, const char* aDefault) {
  std::string v;
  if (aPrivate) v = TextValue(gPolicy, (std::string(aKey) + ".private").c_str());
  return v.empty() ? Get(aKey, aDefault) : v;
}

// The lines that Chromium only reads when it starts, to notice a change.
std::string StartPart(const std::string& aText) {
  std::string all;
  for (const char* key : {"proxy.mode", "proxy.server", "proxy.bypass",
                          "proxy.pac", "fingerprinting", "partition-cookies"}) {
    all += TextValue(aText, key) + "\n";
  }
  return all;
}

// The proxy must be a switch. As a preference it reaches Chromium's network
// process after the context exists, on a channel of its own, and a page opened
// in between connects directly.
void AppendProxySwitches(CefRefPtr<CefCommandLine> aCommandLine) {
  for (const char* name : {"no-proxy-server", "proxy-server", "proxy-bypass-list",
                           "proxy-pac-url", "proxy-auto-detect"}) {
    aCommandLine->RemoveSwitch(name);
  }
  std::string mode = Get("proxy.mode", "system");
  if (mode == "direct") {
    aCommandLine->AppendSwitch("no-proxy-server");
  } else if (mode == "auto_detect") {
    aCommandLine->AppendSwitch("proxy-auto-detect");
  } else if (mode == "pac_script") {
    aCommandLine->AppendSwitchWithValue("proxy-pac-url", Get("proxy.pac", ""));
  } else if (mode == "fixed_servers") {
    aCommandLine->AppendSwitchWithValue("proxy-server", Get("proxy.server", ""));
    aCommandLine->AppendSwitchWithValue("proxy-bypass-list",
                                        Get("proxy.bypass", ""));
  }  // "system": Chromium's own default
}

std::vector<Pref> GlobalPrefs() {
  std::vector<Pref> p;
  p.push_back({"dns_over_https.mode", Str(Get("doh.mode", "off"))});
  p.push_back({"dns_over_https.templates", Str(Get("doh.templates", ""))});
  return p;
}

std::vector<std::string> Items(const std::string& aList) {
  std::vector<std::string> items;
  for (size_t pos = 0; pos < aList.size();) {
    size_t end = std::min(aList.find(',', pos), aList.size());
    if (end > pos) items.push_back(aList.substr(pos, end - pos));
    pos = end + 1;
  }
  return items;
}

// What changes with the sites that have less protection. Not defaults: these
// belong to one kind of window.
std::vector<Pref> ExceptionPrefs(bool aPrivate) {
  std::vector<Pref> p;
  // Third-party cookies, on every page of these hosts. The whole list, so what
  // isn't in it any more is blocked again.
  CefRefPtr<CefDictionaryValue> hosts = CefDictionaryValue::Create();
  for (const std::string& host : Items(TextValue(
           gPolicy, aPrivate ? "unprotected.private" : "unprotected"))) {
    CefRefPtr<CefDictionaryValue> allow = CefDictionaryValue::Create();
    allow->SetInt("setting", CEF_CONTENT_SETTING_VALUE_ALLOW);
    hosts->SetDictionary("*," + host, allow);
  }
  CefRefPtr<CefValue> cookies = CefValue::Create();
  cookies->SetDictionary(hosts);
  p.push_back({"profile.content_settings.exceptions.cookies", cookies});
#ifdef CEF_HAS_BTM_EXCEPTIONS
  CefRefPtr<CefListValue> sites = CefListValue::Create();
  for (const std::string& site :
       Items(TextValue(gPolicy, "bounce-exceptions"))) {
    sites->SetString(sites->GetSize(), site);
  }
  CefRefPtr<CefValue> bounces = CefValue::Create();
  bounces->SetList(sites);
  p.push_back({"cef.btm_exceptions", bounces, false});
#endif
  return p;
}

std::vector<Pref> ProfilePrefs(bool aPrivate) {
  auto on = [&](const char* aKey) { return Get(aKey, aPrivate, "0") == "1"; };
  std::vector<Pref> p;
  // 0 allow, 1 block third-party cookies (CookieControlsMode).
  p.push_back({"profile.cookie_controls_mode",
               Int(atoi(Get("cookies", aPrivate, "1").c_str()))});
  p.push_back({"https_only_mode_enabled", Bool(on("https-only"))});
  p.push_back({"enable_do_not_track", Bool(on("dnt"))});
  p.push_back({"universal_optout.enabled", Bool(on("gpc"))});
  p.push_back({"webrtc.ip_handling_policy",
               Str(Get("webrtc", aPrivate, "default"))});
  // The Chrome Web Store may not add extensions to Blink tabs: it would open a
  // Chromium window, and nothing in Dhyana could show or remove them.
  CefRefPtr<CefListValue> all = CefListValue::Create();
  all->SetString(0, "*");
  CefRefPtr<CefValue> denied = CefValue::Create();
  denied->SetList(all);
  p.push_back({"extensions.install.denylist", denied});
  // Only what InstallDictionary put in place. Chromium downloads the others.
  CefRefPtr<CefListValue> languages = CefListValue::Create();
  if (!SpellingLanguage().empty()) languages->SetString(0, SpellingLanguage());
  CefRefPtr<CefValue> dictionaries = CefValue::Create();
  dictionaries->SetList(languages);
  p.push_back({"spellcheck.dictionaries", dictionaries, false});
  // An older setting. Chromium moves it to the list if that is empty.
  p.push_back({"spellcheck.dictionary", Str(""), false});
  // Fixed: Zen has its own version of these, or doesn't have them at all.
  for (const char* off :
       {"history.saving_disabled!", "credentials_enable_service",
        "autofill.profile_enabled", "autofill.credit_card_enabled",
        "search.suggest_enabled", "alternate_error_pages.enabled",
        "translate.enabled", "signin.allowed", "safebrowsing.enabled",
        "safebrowsing.scout_reporting_enabled", "safebrowsing.surveys_enabled",
        "media_router.enable_media_router", "privacy_sandbox.m1.topics_enabled",
        "privacy_sandbox.m1.fledge_enabled",
        "privacy_sandbox.m1.ad_measurement_enabled"}) {
    std::string name = off;
    bool value = name.back() == '!';  // the one pref that is on
    if (value) name.pop_back();
    p.push_back({name, Bool(value), false});
  }
  return p;
}

}  // namespace

std::string TextValue(const std::string& aText, const char* aKey) {
  std::string key = std::string(aKey) + "=", found;
  size_t pos = 0;
  while (pos < aText.size()) {
    size_t end = aText.find('\n', pos);
    if (end == std::string::npos) end = aText.size();
    if (aText.compare(pos, key.size(), key) == 0) {
      found = aText.substr(pos + key.size(), end - pos - key.size());
    }
    pos = end + 1;
  }
  return found;
}

bool SetPolicy(const std::string& aText) {
  static bool sFirst = true;
  bool sameStart = sFirst || StartPart(aText) == StartPart(gPolicy);
  sFirst = false;
  if (sameStart) {
    gPolicy = aText;
    SetTrackerPolicy(Get("check-trackers", false, "0") == "1",
                     Get("check-trackers", true, "0") == "1");
  }
  return sameStart;
}

std::string PolicyValue(const char* aKey) { return TextValue(gPolicy, aKey); }

bool PolicyIs(const char* aKey, const char* aValue) {
  return TextValue(gPolicy, aKey) == aValue;
}

void MergeSwitch(CefRefPtr<CefCommandLine> aCommandLine, const char* aSwitch,
                 const char* aNames) {
  std::string all = aCommandLine->GetSwitchValue(aSwitch).ToString();
  if (!all.empty()) all += ",";
  all += aNames;
  aCommandLine->RemoveSwitch(aSwitch);
  aCommandLine->AppendSwitchWithValue(aSwitch, all);
}

void AppendPrivacySwitches(CefRefPtr<CefCommandLine> aCommandLine) {
  // Component updates stay on: Chromium's certificate revocation and
  // transparency data, and Widevine, only come that way.
  MergeSwitch(aCommandLine, "disable-features",
              "NetworkTimeServiceQuerying,"     // clients2.google.com/time
              "AimEnabled,"                     // www.google.com/async/folae
              "AimServerEligibilityEnabled,"
              "AimServerRequestOnStartupEnabled,"
              "AimServerRequestOnIdentityChangeEnabled,"
              "AutofillServerCommunication,"    // describes forms to Google
              "SegmentationPlatform,"           // URLs in segmentation_platform/
              "SegmentationPlatformUkmEngine,"  //
              "TranslateRankerQuery,"           // a model from www.gstatic.com
              "TranslateRankerEnforcement,"
              "MediaRouter,"                    // looks for Cast devices
              "OptimizationHints");
  // GPC as a setting that can change at run time (universal_optout.enabled).
  MergeSwitch(aCommandLine, "enable-features",
              "GlobalPrivacyControlApi,UniversalOptOut,UniversalOptOutSettings");
#ifdef CEF_HAS_PARTITIONED_THIRD_PARTY_COOKIES
  if (Get("partition-cookies", "0") == "1") {
    MergeSwitch(aCommandLine, "enable-features",
                "PartitionBlockedThirdPartyCookies");
  }
#endif
  // Chromium's bounce tracking protection is on by itself, with the same times
  // as Firefox's (an hour, and 45 days for sites the user has used). For the
  // host test: at once.
  if (getenv("DHYANA_CEF_HOST_TEST_BOUNCES")) {
    MergeSwitch(aCommandLine, "enable-features",
                "DIPS:grace_period/1s/timer_delay/2s/"
                "client_bounce_detection_timeout/1s");
  }
  aCommandLine->AppendSwitch("disable-domain-reliability");
  aCommandLine->AppendSwitch("no-pings");
  if (!gPolicy.empty()) AppendProxySwitches(aCommandLine);
}

void RegisterPrivacyDefaults(cef_preferences_type_t aType,
                             CefRawPtr<CefPreferenceRegistrar> aRegistrar) {
  // Private contexts share the registration of normal ones; ApplyPolicy sets
  // their own values before their first page.
  std::vector<Pref> prefs = aType == CEF_PREFERENCES_TYPE_GLOBAL
                                ? GlobalPrefs()
                                : ProfilePrefs(false);
  for (Pref& p : prefs) {
    CefString error;
    if (!aRegistrar->SetDefaultPreference(p.name, p.value, error)) {
      Log(0, "privacy: no default for %s: %s", p.name.c_str(),
          error.ToString().c_str());
    }
  }
}

bool ApplyPolicy(CefRefPtr<CefRequestContext> aContext, bool aPrivate) {
  CefRefPtr<CefPreferenceManager> manager = aContext;
  if (!manager) manager = CefPreferenceManager::GetGlobalPreferenceManager();
  if (!manager) return false;
  bool ok = true;
  if (!kTrackerChecksSupported && (Get("check-trackers", false, "0") == "1" ||
                                   Get("check-trackers", true, "0") == "1")) {
    Log(0, "privacy: this CEF can't check for trackers");
    ok = false;
  }
  std::vector<Pref> prefs = aContext ? ProfilePrefs(aPrivate) : GlobalPrefs();
  if (aContext) {
    for (Pref& p : ExceptionPrefs(aPrivate)) prefs.push_back(std::move(p));
  }
  for (Pref& p : prefs) {
    CefString error;
    if (!manager->SetPreference(p.name, p.value, error)) {
      Log(0, "privacy: could not set %s: %s", p.name.c_str(),
          error.ToString().c_str());
      if (p.required) ok = false;
    }
  }
  return ok;
}

}  // namespace dhyana
