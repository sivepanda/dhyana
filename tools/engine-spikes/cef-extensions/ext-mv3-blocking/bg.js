// Needs a policy install: Chromium grants webRequestBlocking to MV3 only then.
const say = (k, v) => fetch("http://127.0.0.1:8787/report", {method: "POST", body: JSON.stringify({from: "mv3-policy", k, v})}).catch(() => {});
chrome.webRequest.onBeforeRequest.addListener(d => { if (!/wrblock/.test(d.url)) return; say("cancelled", {u: d.url, tabId: d.tabId}); return {cancel: true}; }, {urls: ["<all_urls>"]}, ["blocking"]);
chrome.permissions.getAll(p => say("start", p.permissions));
chrome.management?.getSelf?.(s => say("self", s.installType));
