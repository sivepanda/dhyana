// The webRequest calls uBlock Origin's Chromium build relies on.
const say = (k, v) => fetch("http://127.0.0.1:8787/report", {method: "POST", body: JSON.stringify({from: "mv2-bg", k, v})}).catch(() => {});
say("bg start", {incognito: chrome.extension.inIncognitoContext});
chrome.webRequest.onBeforeRequest.addListener(d => {
  if (!/wrblock|blockme/.test(d.url)) return;
  say("cancelled", {u: d.url, type: d.type, tabId: d.tabId}); return {cancel: true};
}, {urls: ["<all_urls>"]}, ["blocking"]);
chrome.webRequest.onHeadersReceived.addListener(d => {
  if (d.type !== "main_frame") return;
  say("csp injected", d.url);
  d.responseHeaders.push({name: "Content-Security-Policy", value: "worker-src 'none'"});
  return {responseHeaders: d.responseHeaders};
}, {urls: ["http://*/*"]}, ["blocking", "responseHeaders", "extraHeaders"]);
// uBlock Origin's MV2 build applies cosmetic filters and scriptlets this way.
const err = () => chrome.runtime.lastError?.message || "ok";
chrome.runtime.onMessage.addListener((m, s, r) => {
  r({});
  if (s.frameId) return;
  const id = s.tab.id;
  chrome.tabs.insertCSS(id, {code: "#ad{display:none!important}"}, () => say("insertCSS plain", err()));
  chrome.tabs.insertCSS(id, {code: "#ad{display:none!important}", cssOrigin: "user", frameId: 0, runAt: "document_start"}, () => say("insertCSS user", err()));
  chrome.tabs.executeScript(id, {code: "document.title", frameId: 0}, v => say("executeScript", v || err()));
});
