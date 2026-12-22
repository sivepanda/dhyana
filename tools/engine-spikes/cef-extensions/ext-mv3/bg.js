const S = "http://127.0.0.1:8787/report";
const say = (k, v) => fetch(S, {method: "POST", body: JSON.stringify({from: "mv3-sw", k, v})}).catch(() => {});
const tryit = async (k, f) => { try { say(k, (await f()) ?? "ok"); } catch (e) { say(k, "ERR " + e.message); } };
// Registered first, synchronously, like a real extension.
chrome.runtime.onMessage.addListener((m, s, r) => { say("onMessage", {m, tab: s.tab?.id, frame: s.frameId}); r({pong: 1}); });
chrome.tabs.onUpdated.addListener((id, c) => say("tabs.onUpdated", {id, c}));
chrome.tabs.onCreated.addListener(t => say("tabs.onCreated", t.id));
chrome.tabs.onActivated.addListener(t => say("tabs.onActivated", t));
let done = false;
chrome.webNavigation.onCompleted.addListener(async d => {
  if (d.frameId) return;
  say("webNavigation.onCompleted", {tabId: d.tabId, url: d.url});
  if (done || !d.url.includes("page.html")) return;
  done = true;
  await tryit("scripting.executeScript", async () => (await chrome.scripting.executeScript({target: {tabId: d.tabId}, func: () => document.title}))[0].result);
  await tryit("scripting.insertCSS", () => chrome.scripting.insertCSS({target: {tabId: d.tabId}, css: "#ad{display:none}"}));
  await tryit("tabs.sendMessage", () => chrome.tabs.sendMessage(d.tabId, "hi"));
  await tryit("tabs.get", async () => { const t = await chrome.tabs.get(d.tabId); return {id: t.id, windowId: t.windowId, url: t.url, active: t.active}; });
  await tryit("tabs.query all", async () => (await chrome.tabs.query({})).length);
  await tryit("tabs.query active", async () => (await chrome.tabs.query({active: true, currentWindow: true})).length);
  await tryit("windows.getAll", async () => (await chrome.windows.getAll()).length);
  await tryit("action.setBadgeText", () => chrome.action.setBadgeText({text: "7", tabId: d.tabId}));
  await tryit("action.getBadgeText", () => chrome.action.getBadgeText({tabId: d.tabId}));
  await tryit("action.openPopup", () => chrome.action.openPopup());
  await tryit("dnr.getMatchedRules", async () => (await chrome.declarativeNetRequest.getMatchedRules()).rulesMatchedInfo.length);
  await tryit("tabs.create", async () => (await chrome.tabs.create({url: "http://127.0.0.1:8787/blank"})).id);
  await tryit("tabs.captureVisibleTab", () => chrome.tabs.captureVisibleTab().then(u => u.length));
  await tryit("tabs.update muted", () => chrome.tabs.update(d.tabId, {muted: true}).then(() => "ok"));
});
chrome.webRequest.onBeforeRequest.addListener(d => { if (/blockme|ws/.test(d.url)) say("webRequest.observe", {u: d.url, type: d.type, tabId: d.tabId}); }, {urls: ["<all_urls>"]});
try {
  chrome.webRequest.onBeforeRequest.addListener(d => { say("wr.blocking fired", d.url); return {cancel: true}; }, {urls: ["*://*/wrblock*", "ws://*/wrblock*"]}, ["blocking"]);
  say("wr.blocking listener", "added");
} catch (e) { say("wr.blocking listener", "ERR " + e.message); }
(async () => {
  say("sw start", {incognito: chrome.extension?.inIncognitoContext, id: chrome.runtime.id, wrb: chrome.runtime.getManifest().permissions.includes("webRequestBlocking")});
  const {n = 0} = await chrome.storage.local.get("n");
  await chrome.storage.local.set({n: n + 1});
  say("storage runs before", n);
  await tryit("dnr.updateDynamicRules", () => chrome.declarativeNetRequest.updateDynamicRules({removeRuleIds: [1], addRules: [{id: 1, action: {type: "block"}, condition: {urlFilter: "blockme"}}]}));
  await tryit("contextMenus.create", () => new Promise((r, j) => chrome.contextMenus.create({id: "x", title: "x"}, () => chrome.runtime.lastError ? j(chrome.runtime.lastError) : r("ok"))));
  await tryit("userScripts", async () => (await chrome.userScripts.getScripts()).length);
  await tryit("dnr caps", () => ({dyn: chrome.declarativeNetRequest.MAX_NUMBER_OF_DYNAMIC_RULES, guaranteed: chrome.declarativeNetRequest.GUARANTEED_MINIMUM_STATIC_RULES, regex: chrome.declarativeNetRequest.MAX_NUMBER_OF_REGEX_RULES}));
})();
