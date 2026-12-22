chrome.storage.local.get("n").then(async v => {
  let tabs; try { tabs = (await chrome.tabs.query({active: true})).length; } catch (e) { tabs = e.message; }
  fetch("http://127.0.0.1:8787/report", {method: "POST", body: JSON.stringify({from: "popup", k: "apis", v: {storage: v, tabs, viewType: chrome.extension.getViews({type: "popup"}).length, id: chrome.runtime.id}})});
  h.textContent = "popup " + JSON.stringify(v);
});
