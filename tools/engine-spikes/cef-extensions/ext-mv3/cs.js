const early = document.documentElement ? !document.body : true;
const rep = (k, v) => chrome.runtime.sendMessage({k, v});
if (window === top) {
  rep("cs document_start", {early, iso: typeof window.__main}).then(r => rep("cs reply", r));
  chrome.runtime.onMessage.addListener((m, s, r) => r("cs got " + m));
}
