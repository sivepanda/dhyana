// popup.html#<command>,<argument>: does it and puts the result in the title.
const path = (tab) => new URL(tab.url || tab.pendingUrl || "about:none").pathname;
const commands = {
  async active() {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const self = await chrome.tabs.getCurrent();
    return `${tabs.map(path)} self:${self ? self.id : "none"}`;
  },
  async all() {
    const tabs = await chrome.tabs.query({});
    return tabs.map((t) => `${t.windowId}/${t.index}/${t.active}/${t.pinned}${path(t)}`).join(" ");
  },
  async match(url) {
    return (await chrome.tabs.query({ url })).map(path).join(" ");
  },
  async create(url) {
    const tab = await chrome.tabs.create({ url, active: false });
    return `${tab.windowId}/${tab.index}${path(tab)}`;
  },
  async select(index) {
    const [tab] = await chrome.tabs.query({ index: Number(index) });
    return path(await chrome.tabs.update(tab.id, { active: true }));
  },
  async close(index) {
    const [tab] = await chrome.tabs.query({ index: Number(index) });
    await chrome.tabs.remove(tab.id);
    return (await chrome.tabs.query({})).length;
  },
  // Only possible with activeTab, which a click on the button gives.
  async inject() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const [r] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => document.title,
    });
    return r.result;
  },
  async capture() {
    return (await chrome.tabs.captureVisibleTab()).slice(0, 15);
  },
  async update() {
    return (await chrome.runtime.requestUpdateCheck()).status;
  },
  async grow() {
    document.body.style.width = "5000px";
    return "ok";
  },
  async keep(value) {
    localStorage.kept = value;
    return value;
  },
  async kept() {
    return localStorage.kept;
  },
  async nopopup() {
    await chrome.action.setPopup({ popup: "" });
    return "ok";
  },
};
const [name, argument] = decodeURIComponent(location.hash.slice(1) || "active").split(/,(.*)/s);
commands[name](argument).then(
  (result) => (document.title = `${name}=${result}`),
  (error) => (document.title = `${name}!${error.message}`)
);
