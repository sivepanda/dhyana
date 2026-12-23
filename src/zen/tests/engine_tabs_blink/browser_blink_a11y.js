/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// A Blink page as Gecko's accessibility service shows it: the tree, focus,
// text and caret events, and actions. Without the service nothing is sent.
// Starts and stops the service itself, and leaves it stopped.

const PAGE = BLINK_BASE + "blink_a11y.html";
const EVENT_TOPIC = "accessible-event";

let service = null;

function role(acc) {
  return service.getStringRole(acc.role);
}

function find(acc, test) {
  if (test(acc)) {
    return acc;
  }
  for (let child = acc.firstChild; child; child = child.nextSibling) {
    let found = find(child, test);
    if (found) {
      return found;
    }
  }
  return null;
}

function byId(doc, id) {
  return find(doc, acc => {
    try {
      return acc.id === id;
    } catch (e) {
      return false;
    }
  });
}

/** The page's document accessible, once `ready` says it is complete. */
async function pageDocument(browser, ready = () => true) {
  let doc;
  await TestUtils.waitForCondition(
    () => {
      try {
        let outer = service.getAccessibleFor(placeholderOf(browser));
        doc = outer?.firstChild;
        return doc && role(doc) === "document" && ready(doc);
      } catch (e) {
        return false;
      }
    },
    "The Blink page has an accessible document",
    100,
    200
  );
  return doc;
}

/** Collects events of `type` that `test` accepts; resolves with the first. */
function waitForA11yEvent(type, test, what) {
  return new Promise((resolve, reject) => {
    // eslint-disable-next-line mozilla/no-arbitrary-setTimeout
    let timer = setTimeout(() => {
      Services.obs.removeObserver(observer, EVENT_TOPIC);
      reject(new Error(`No event: ${what}`));
    }, 20000);
    function observer(subject) {
      let event = subject.QueryInterface(Ci.nsIAccessibleEvent);
      if (event.eventType !== type) {
        return;
      }
      let matches = false;
      try {
        matches = test(event);
      } catch (e) {}
      if (matches) {
        clearTimeout(timer);
        Services.obs.removeObserver(observer, EVENT_TOPIC);
        ok(true, `Event: ${what}`);
        resolve(event);
      }
    }
    Services.obs.addObserver(observer, EVENT_TOPIC);
  });
}

function updates(browser) {
  return surfaceOf(browser).frameStats.accessibilityUpdates;
}

async function startService() {
  let started = TestUtils.topicObserved(
    "a11y-init-or-shutdown",
    (_, data) => data === "1"
  );
  service = Cc["@mozilla.org/accessibilityService;1"].getService(
    Ci.nsIAccessibilityService
  );
  await started;
}

async function stopService() {
  let stopped = TestUtils.topicObserved(
    "a11y-init-or-shutdown",
    (_, data) => data === "0"
  );
  service = null;
  Cu.forceGC();
  Cu.forceCC();
  Cu.forceGC();
  await stopped;
}

add_setup(setupBlink);

add_task(async function test_blink_accessibility() {
  if (!blinkAvailable()) {
    ok(true, "Built without the Blink engine; nothing to test");
    return;
  }
  Assert.ok(!Services.appinfo.accessibilityEnabled, "Accessibility is off");
  let tab = await openBlinkTab(PAGE);
  let browser = tab.linkedBrowser;
  await waitForPage(browser, PAGE, "Blink a11y");
  // Give a tree that shouldn't come the time to come.
  // eslint-disable-next-line mozilla/no-arbitrary-setTimeout
  await new Promise(resolve => setTimeout(resolve, 1500));
  Assert.equal(updates(browser), 0, "Nothing is sent without accessibility");

  await startService();
  await (async () => {
    await testTree(browser);
    await testFocusAndText(browser);
    await testLiveChanges(browser);
    await testActions(browser);
  })();
  await stopService();

  let count = updates(browser);
  // Something changes in the page; nobody may hear of it.
  EventUtils.synthesizeKey("n", {}, window);
  // eslint-disable-next-line mozilla/no-arbitrary-setTimeout
  await new Promise(resolve => setTimeout(resolve, 1000));
  Assert.equal(updates(browser), count, "Off again with the service");

  // And on again: the same page from the start.
  await startService();
  await (async () => {
    let doc = await pageDocument(browser, d => byId(d, "heading"));
    Assert.equal(doc.name, browser.contentTitle, "Back after a restart");
    // Closing the tab with accessibility on must leave nothing behind.
    await removeTab(tab);
    let gone = false;
    try {
      gone = !doc.parent || !doc.firstChild;
    } catch (e) {
      gone = true;
    }
    Assert.ok(gone, "The document is defunct after the tab closed");
  })();
  await stopService();
});

async function testTree(browser) {
  let doc = await pageDocument(
    browser,
    d => byId(d, "table") && find(d, a => a.name === "Inside the frame")
  );
  Assert.greater(updates(browser), 0, "The host sends the tree now");
  Assert.equal(role(doc.parent), "internal frame", "Inside an outer document");
  Assert.equal(doc.name, "Blink a11y", "Document name");
  Assert.equal(
    doc.QueryInterface(Ci.nsIAccessibleDocument).URL,
    PAGE,
    "Document URL"
  );
  for (let [id, wantRole, wantName] of [
    ["main", "landmark", null],
    ["heading", "heading", "Hello heading"],
    ["para", "paragraph", null],
    ["link", "link", "linked"],
    ["button", "pushbutton", "Press me"],
    ["input", "entry", "Your name"],
    ["check", "checkbutton", "Agree"],
    ["range", "slider", "Volume"],
    ["list", "list", null],
    ["table", "table", null],
    ["img", "graphic", "A red dot"],
    ["frame", "internal frame", "Inner frame"],
  ]) {
    let acc = byId(doc, id);
    Assert.ok(acc, `#${id} has an accessible`);
    if (acc) {
      Assert.equal(role(acc), wantRole, `Role of #${id}`);
      if (wantName !== null) {
        Assert.equal(acc.name, wantName, `Name of #${id}`);
      }
    }
  }

  let state = {};
  let extra = {};
  byId(doc, "check").getState(state, extra);
  Assert.ok(
    state.value & Ci.nsIAccessibleStates.STATE_CHECKED,
    "The checkbox is checked"
  );
  let range = byId(doc, "range").QueryInterface(Ci.nsIAccessibleValue);
  Assert.equal(range.currentValue, 4, "Slider value");
  Assert.equal(range.maximumValue, 10, "Slider maximum");
  let table = byId(doc, "table").QueryInterface(Ci.nsIAccessibleTable);
  Assert.equal(table.rowCount, 2, "Rows");
  Assert.equal(table.columnCount, 2, "Columns");
  Assert.equal(table.getCellAt(1, 1).firstChild.name, "b1", "A cell");

  let para = byId(doc, "para").QueryInterface(Ci.nsIAccessibleText);
  Assert.equal(para.getText(0, -1), "Some \ufffc text", "Hypertext");
  Assert.equal(
    byId(doc, "input").QueryInterface(Ci.nsIAccessibleText).getText(0, -1),
    "abc",
    "The field's text"
  );

  // Screen bounds, against the element's own box: the heading is 40px high
  // at the page's top left corner.
  let dpr = window.devicePixelRatio;
  let bounds = acc => {
    let [x, y, w, h] = [{}, {}, {}, {}];
    acc.getBounds(x, y, w, h);
    return [x.value, y.value, w.value, h.value];
  };
  let page = bounds(service.getAccessibleFor(placeholderOf(browser)));
  let heading = bounds(byId(doc, "heading"));
  info(`page ${page}, heading ${heading}, dpr ${dpr}`);
  Assert.lessOrEqual(Math.abs(heading[0] - page[0]), 2, "Heading x");
  Assert.lessOrEqual(Math.abs(heading[1] - page[1]), 2, "Heading y");
  Assert.lessOrEqual(Math.abs(heading[3] - 40 * dpr), 2, "Heading height");
  let hit = doc.getDeepestChildAtPoint(heading[0] + 5, heading[1] + 10);
  Assert.equal(hit?.name, "Hello heading", "Hit testing finds the heading");
}

async function testFocusAndText(browser) {
  let doc = await pageDocument(browser);
  let focused = waitForA11yEvent(
    Ci.nsIAccessibleEvent.EVENT_FOCUS,
    e => e.accessible.id === "input",
    "focus on the field"
  );
  byId(doc, "input").takeFocus();
  await focused;
  // The page's element, or the field for input methods inside it.
  Assert.ok(
    placeholderOf(browser).contains(document.activeElement),
    "takeFocus focuses the tab too"
  );
  Assert.equal(service.getAccessibleFor(document).focusedChild?.id, "input",
    "Gecko finds the focused accessible");

  EventUtils.synthesizeKey("KEY_End", {}, window);
  let inserted = waitForA11yEvent(
    Ci.nsIAccessibleEvent.EVENT_TEXT_INSERTED,
    e =>
      e.accessible.id === "input" &&
      e.QueryInterface(Ci.nsIAccessibleTextChangeEvent).modifiedText === "d",
    "text inserted"
  );
  let caret = waitForA11yEvent(
    Ci.nsIAccessibleEvent.EVENT_TEXT_CARET_MOVED,
    e =>
      e.accessible.id === "input" &&
      e.QueryInterface(Ci.nsIAccessibleCaretMoveEvent).caretOffset === 4,
    "the caret moved"
  );
  EventUtils.synthesizeKey("d", {}, window);
  let event = (await inserted).QueryInterface(Ci.nsIAccessibleTextChangeEvent);
  Assert.equal(event.start, 3, "Inserted at the end");
  Assert.ok(event.isInserted, "An insertion");
  await caret;

  let removed = waitForA11yEvent(
    Ci.nsIAccessibleEvent.EVENT_TEXT_REMOVED,
    e => e.accessible.id === "input",
    "text removed"
  );
  EventUtils.synthesizeKey("KEY_Backspace", {}, window);
  await removed;

  // Tab moves through the page: from the field to the checkbox.
  focused = waitForA11yEvent(
    Ci.nsIAccessibleEvent.EVENT_FOCUS,
    e => e.accessible.id === "check",
    "Tab focuses the checkbox"
  );
  EventUtils.synthesizeKey("KEY_Tab", {}, window);
  await focused;
  let unchecked = waitForA11yEvent(
    Ci.nsIAccessibleEvent.EVENT_STATE_CHANGE,
    e => {
      let change = e.QueryInterface(Ci.nsIAccessibleStateChangeEvent);
      return (
        e.accessible.id === "check" &&
        change.state === Ci.nsIAccessibleStates.STATE_CHECKED &&
        !change.isEnabled
      );
    },
    "Space unchecks it"
  );
  EventUtils.synthesizeKey(" ", {}, window);
  await unchecked;
}

async function testLiveChanges(browser) {
  let doc = await pageDocument(browser);
  let focused = waitForA11yEvent(
    Ci.nsIAccessibleEvent.EVENT_FOCUS,
    e => e.accessible.id === "button",
    "focus on the button"
  );
  byId(doc, "button").takeFocus();
  await focused;

  let news = waitForA11yEvent(
    Ci.nsIAccessibleEvent.EVENT_TEXT_INSERTED,
    e =>
      e.QueryInterface(Ci.nsIAccessibleTextChangeEvent).modifiedText ===
      "News just in",
    "text in the live region"
  );
  EventUtils.synthesizeKey("n", {}, window);
  let region = (await news).accessible;
  let live = "";
  try {
    live = region.attributes.getStringProperty("container-live");
  } catch (e) {}
  Assert.equal(live, "polite", "The region says it is live");

  let renamed = waitForA11yEvent(
    Ci.nsIAccessibleEvent.EVENT_TEXT_INSERTED,
    e => e.accessible.id === "button",
    "the button's text changed"
  );
  EventUtils.synthesizeKey("n", {}, window);
  await renamed;
  Assert.equal(byId(doc, "button").name, "Pressed", "And so did its name");

  // By identity: an accessible that is gone doesn't tell its role.
  let item = byId(doc, "list").firstChild;
  let hidden = waitForA11yEvent(
    Ci.nsIAccessibleEvent.EVENT_HIDE,
    e => e.accessible === item,
    "a list item went away"
  );
  EventUtils.synthesizeKey("n", {}, window);
  await hidden;
  await TestUtils.waitForCondition(
    () => byId(doc, "list").childCount === 1,
    "One item is left"
  );
}

async function testActions(browser) {
  let doc = await pageDocument(browser);
  let input = byId(doc, "input");
  input.QueryInterface(Ci.nsIAccessibleEditableText).setTextContents("typed");
  await TestUtils.waitForCondition(
    () =>
      input.QueryInterface(Ci.nsIAccessibleText).getText(0, -1) === "typed",
    "Setting the value"
  );
  let text = input.QueryInterface(Ci.nsIAccessibleText);
  text.setSelectionBounds(0, 1, 3);
  await TestUtils.waitForCondition(() => {
    let [start, end] = [{}, {}];
    try {
      text.getSelectionBounds(0, start, end);
    } catch (e) {
      return false;
    }
    return start.value === 1 && end.value === 3;
  }, "Setting the selection");

  let button = byId(doc, "button");
  Assert.equal(button.actionCount, 1, "The button has an action");
  button.doAction(0);
  await TestUtils.waitForCondition(
    () => browser.contentTitle === "clicked",
    "The action clicked the button"
  );
  await TestUtils.waitForCondition(
    () => doc.name === "clicked",
    "The document's name follows the title"
  );
}

add_task(async function test_caret_browsing_key() {
  if (!blinkAvailable()) {
    return;
  }
  await SpecialPowers.pushPrefEnv({
    set: [
      ["accessibility.warn_on_browsewithcaret", false],
      ["accessibility.browsewithcaret_shortcut.enabled", true],
      ["accessibility.browsewithcaret", false],
    ],
  });
  let tab = await openBlinkTab(PAGE);
  await waitForPage(tab.linkedBrowser, PAGE);
  placeholderOf(tab.linkedBrowser).focus();
  EventUtils.synthesizeKey("KEY_F7", {}, window);
  await TestUtils.waitForCondition(
    () => Services.prefs.getBoolPref("accessibility.browsewithcaret"),
    "F7 in a Blink tab turns caret browsing on"
  );
  EventUtils.synthesizeKey("KEY_F7", {}, window);
  await TestUtils.waitForCondition(
    () => !Services.prefs.getBoolPref("accessibility.browsewithcaret"),
    "And off"
  );
  await removeTab(tab);
  await SpecialPowers.popPrefEnv();
});
