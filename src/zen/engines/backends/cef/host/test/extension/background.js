// Reports in the button's title what it saw. The test reads that.
const seen = [];
function report(what) {
  seen.push(what);
  chrome.action.setTitle({ title: seen.join(" ") });
}
const path = (tab) => new URL(tab.url || tab.pendingUrl || "about:none").pathname;

chrome.action.setBadgeText({ text: chrome.runtime.getManifest().version });
chrome.tabs.onCreated.addListener((tab) => report(`created:${tab.windowId}`));
chrome.tabs.onActivated.addListener((info) => report(`activated:${info.windowId}`));
chrome.tabs.onUpdated.addListener((id, change, tab) => {
  if (change.status == "complete") report(`complete:${path(tab)}`);
});
chrome.tabs.onRemoved.addListener((id, info) => report(`removed:${info.windowId}`));
chrome.action.onClicked.addListener((tab) => report(`clicked:${path(tab)}`));
chrome.runtime.onUpdateAvailable.addListener(() => chrome.runtime.reload());
