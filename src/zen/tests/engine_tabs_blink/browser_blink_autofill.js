/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Saved logins, generated passwords, addresses and cards in Blink tabs
// (ZenEngineAutofill). All credentials here are made up.

const { HttpServer } = ChromeUtils.importESModule(
  "resource://testing-common/httpd.sys.mjs"
);
const { LoginTestUtils } = ChromeUtils.importESModule(
  "resource://testing-common/LoginTestUtils.sys.mjs"
);
const { FormAutofillUtils } = ChromeUtils.importESModule(
  "resource://gre/modules/shared/FormAutofillUtils.sys.mjs"
);
const { formAutofillStorage } = ChromeUtils.importESModule(
  "resource://autofill/FormAutofillStorage.sys.mjs"
);

// Fields are 30px high rows, 40px apart, from the top of the page. The title
// tells what the page sees.
const STYLE = `<style>
  body { margin: 0 } form { margin: 0 }
  input, select, button, iframe { position: absolute; left: 10px; width: 300px;
    height: 30px; box-sizing: border-box; border: 1px solid }
  ${[0, 1, 2, 3, 4, 5, 6].map(i => `.r${i} { top: ${10 + i * 40}px }`).join("\n")}
</style>`;
const REPORT = `<script>
  setInterval(() => {
    let text = [...document.querySelectorAll("input, select")]
      .map(e => e.name + "=" + e.value).join("&");
    if (document.title != text) document.title = text;
  }, 50);
</script>`;
const LOGIN = `<form action="/done" method="post">
  <input class="r0" name="user" autocomplete="username">
  <input class="r1" name="pass" type="password">
  <button class="r2">Log in</button></form>`;

const PAGES = {
  "/login": LOGIN + REPORT,
  "/done": "<title>done</title>Done",
  "/fetch": `<form id="f"><input class="r0" name="user" autocomplete="username">
    <input class="r1" name="pass" type="password">
    <button class="r2" type="button" id="b">Log in</button></form>
    <script>b.onclick = async () => {
      await fetch("/done", { method: "POST" }); f.remove(); document.title = "gone";
    };</script>`,
  "/signup": `<form action="/done" method="post">
    <input class="r0" name="user" autocomplete="username">
    <input class="r1" name="pass" type="password" autocomplete="new-password">
    <input class="r2" name="again" type="password" autocomplete="new-password">
    <button class="r3">Sign up</button></form>` + REPORT,
  "/address": `<form action="/done" method="post">
    <input class="r0" name="name" autocomplete="name">
    <input class="r1" name="street" autocomplete="street-address">
    <input class="r2" name="city" autocomplete="address-level2">
    <input class="r3" name="zip" autocomplete="postal-code">
    <select class="r4" name="country" autocomplete="country">
      <option value=""><option value="DE">Germany<option value="US">United States</select>
    <button class="r5">Next</button></form>` + REPORT,
  "/card": `<form action="/done" method="post">
    <input class="r0" name="ccname" autocomplete="cc-name">
    <input class="r1" name="number" autocomplete="cc-number">
    <input class="r2" name="month" autocomplete="cc-exp-month">
    <input class="r3" name="year" autocomplete="cc-exp-year">
    <button class="r4">Pay</button></form>` + REPORT,
  // Tries to pass for the user, and to be seen by the script's world.
  "/fake": LOGIN + `<script>
    Object.prototype.leak = 1;
    HTMLInputElement.prototype.focus.call(document.querySelector("input"));
    setTimeout(() => {
      let [u, p] = document.querySelectorAll("input");
      for (let type of ["focusin", "click", "input", "change"])
        u.dispatchEvent(new Event(type, { bubbles: true, composed: true }));
      u.value = "forged"; p.value = "forged-password";
      document.querySelector("form").dispatchEvent(new Event("submit", { bubbles: true }));
      history.pushState(null, "", "#sent");
      document.title = "faked";
    }, 300);
  </script>`,
};

let siteA, siteB;

function startSite() {
  let server = new HttpServer();
  for (let [path, body] of Object.entries(PAGES)) {
    server.registerPathHandler(path, (_request, response) => {
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      response.write("<!DOCTYPE html>" + STYLE + body);
    });
  }
  // /frame?attributes: the rest of the query is the iframe's URL.
  server.registerPathHandler("/frame", (request, response) => {
    let params = new URLSearchParams(request.queryString);
    let sandbox = params.has("sandbox") ? 'sandbox="allow-scripts allow-forms"' : "";
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.write(`<!DOCTYPE html>${STYLE}<title>frame</title>
      <iframe ${sandbox} src="${params.get("src")}" style="top: 100px; left: 50px;
        width: 400px; height: 300px; border: 0"></iframe>
      <script>onmessage = e => { document.title = e.data; }</script>`);
  });
  server.registerPathHandler("/framed-login", (_request, response) => {
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.write(`<!DOCTYPE html>${STYLE}${LOGIN}<script>
      setInterval(() => {
        let [u, p] = document.querySelectorAll("input");
        parent.postMessage("user=" + u.value + "&pass=" + p.value, "*");
      }, 50);</script>`);
  });
  server.start(-1);
  registerCleanupFunction(() => new Promise(r => server.stop(r)));
  return `http://127.0.0.1:${server.identity.primaryPort}`;
}

const popup = () => document.getElementById("PopupAutoComplete");
const isPopupOpen = () => popup().state == "open";
const rows = () =>
  isPopupOpen() ? [...popup().richlistbox.children].filter(r => !r.collapsed) : [];
const row = i => ({ x: 100, y: 25 + i * 40 });

function clickAt(browser, { x, y }, win = window) {
  EventUtils.synthesizeMouseAtPoint(
    browser.contentRect.left + x,
    browser.contentRect.top + y,
    {},
    win
  );
}

async function type(browser, point, text, win = window) {
  clickAt(browser, point, win);
  // The click reaches the page through two processes.
  await new Promise(r => setTimeout(r, 300)); // eslint-disable-line mozilla/no-arbitrary-setTimeout
  EventUtils.sendString(text, win);
  await new Promise(r => setTimeout(r, 300)); // eslint-disable-line mozilla/no-arbitrary-setTimeout
}

const settle = (ms = 1200) => new Promise(r => setTimeout(r, ms)); // eslint-disable-line mozilla/no-arbitrary-setTimeout

async function waitForTitle(browser, title, what) {
  await TestUtils.waitForCondition(
    () => browser.contentTitle === title,
    `${what}: ${title}`,
    100,
    100
  ).catch(e => {
    info(`Last title: ${browser.contentTitle}`);
    throw e;
  });
}

async function waitForPopup(style, what) {
  await TestUtils.waitForCondition(
    () => rows().some(r => r.getAttribute("originaltype") == style),
    `The popup shows ${style} (${what})`,
    100,
    100
  ).catch(e => {
    info(`Rows: ${rows().map(r => r.getAttribute("originaltype"))}`);
    throw e;
  });
  return rows().filter(r => r.getAttribute("originaltype") == style);
}

const notification = (id, browser) =>
  browser.documentGlobal.PopupNotifications.getNotification(id, browser);

async function waitForDoorhanger(browser, what) {
  await TestUtils.waitForCondition(
    () =>
      notification("password", browser) && PopupNotifications.panel.state == "open",
    `The password doorhanger opened (${what})`,
    100,
    100
  );
  return PopupNotifications.panel.firstElementChild;
}

async function acceptDoorhanger(doorhanger, topic) {
  let changed = TestUtils.topicObserved(
    "passwordmgr-storage-changed",
    (_subject, data) => data == topic
  );
  doorhanger.button.click();
  await changed;
}

const logins = async () =>
  (await Services.logins.getAllLogins()).map(l => [
    l.origin, l.formActionOrigin, l.username, l.password,
  ]);

async function addLogin(origin, username, password) {
  await Services.logins.addLoginAsync(
    LoginTestUtils.testData.formLogin({
      origin,
      formActionOrigin: origin,
      username,
      password,
    })
  );
}

async function open(url) {
  let tab = await openBlinkTab(url);
  await TestUtils.waitForCondition(
    () => !tab.linkedBrowser.isLoadingDocument,
    "Loaded"
  );
  return tab;
}

add_setup(async function () {
  await SpecialPowers.pushPrefEnv({
    set: [
      ["signon.rememberSignons", true],
      ["signon.autofillForms", true],
      ["signon.generation.available", true],
      ["signon.generation.enabled", true],
      ["signon.suggestImportCount", 0],
      ["signon.firefoxRelay.feature", "disabled"],
      ["security.notification_enable_delay", 0],
      ["extensions.formautofill.addresses.supported", "on"],
      ["extensions.formautofill.addresses.enabled", true],
      ["extensions.formautofill.addresses.capture.enabled", true],
      // By default a US address is only saved with its state, which the form
      // doesn't have.
      [
        "extensions.formautofill.addresses.capture.requiredFields",
        "street-address,postal-code,address-level2",
      ],
      ["extensions.formautofill.creditCards.supported", "on"],
      ["extensions.formautofill.creditCards.enabled", true],
      ["extensions.formautofill.addresses.supportedCountries", "US,DE"],
    ],
  });
  if (!blinkAvailable()) {
    return;
  }
  await setupBlink();
  siteA = startSite();
  siteB = startSite();
  registerCleanupFunction(() => Services.logins.removeAllUserFacingLoginsAsync());
});

function blinkTask(task) {
  add_task(async function () {
    if (!blinkAvailable()) {
      Assert.ok(true, "Blink isn't in this build; nothing to test");
      return;
    }
    info(`--- ${task.name}`);
    await Services.logins.removeAllUserFacingLoginsAsync();
    await task();
  });
}

blinkTask(async function test_save_update_and_autofill() {
  let tab = await open(siteA + "/login");
  let browser = tab.linkedBrowser;
  await type(browser, row(0), "alice");
  await type(browser, row(1), "made-up-1");
  await waitForTitle(browser, "user=alice&pass=made-up-1", "Typed");
  EventUtils.synthesizeKey("KEY_Enter");
  let doorhanger = await waitForDoorhanger(browser, "save");
  Assert.deepEqual(await logins(), [], "Nothing is saved before the user agrees");
  await acceptDoorhanger(doorhanger, "addLogin");
  Assert.deepEqual(
    await logins(),
    [[siteA, siteA, "alice", "made-up-1"]],
    "Saved for the frame's origin and the form's action"
  );
  await removeTab(tab);

  info("The next visit is filled without a click");
  tab = await open(siteA + "/login");
  browser = tab.linkedBrowser;
  await waitForTitle(browser, "user=alice&pass=made-up-1", "Autofilled");

  info("Another password asks to update");
  await type(browser, row(1), "x");
  EventUtils.synthesizeKey("KEY_Enter");
  doorhanger = await waitForDoorhanger(browser, "update");
  await acceptDoorhanger(doorhanger, "modifyLogin");
  let [saved] = await logins();
  Assert.equal(saved[2], "alice", "Same login");
  Assert.notEqual(saved[3], "made-up-1", "New password");
  Assert.ok(saved[3].includes("x"), "The one that was submitted");
  await removeTab(tab);

  info("Another origin gets nothing");
  tab = await open(siteB + "/login");
  await settle();
  Assert.equal(tab.linkedBrowser.contentTitle, "user=&pass=", "Not filled");
  await removeTab(tab);
});

blinkTask(async function test_save_after_fetch() {
  let tab = await open(siteA + "/fetch");
  let browser = tab.linkedBrowser;
  await type(browser, row(0), "bob");
  await type(browser, row(1), "made-up-2");
  clickAt(browser, row(2));
  await waitForTitle(browser, "gone", "The form went away");
  await acceptDoorhanger(await waitForDoorhanger(browser, "fetch"), "addLogin");
  Assert.deepEqual(await logins(), [[siteA, siteA, "bob", "made-up-2"]], "Saved");
  await removeTab(tab);
});

blinkTask(async function test_choose_from_popup() {
  await addLogin(siteA, "alice", "made-up-1");
  await addLogin(siteA, "bob", "made-up-2");
  await addLogin(siteB, "mallory", "made-up-3");
  let tab = await open(siteA + "/login");
  let browser = tab.linkedBrowser;
  await settle();
  Assert.equal(browser.contentTitle, "user=&pass=", "Two logins: none is filled");

  clickAt(browser, row(0));
  let items = await waitForPopup("loginWithOrigin", "username");
  Assert.deepEqual(
    items.map(i => i.querySelector("autocomplete-row-item").label).sort(),
    ["alice", "bob"],
    "Only this origin's logins"
  );
  let rect = popup().getOuterScreenRect();
  Assert.less(
    Math.abs(rect.left - (browser.contentRect.left + window.mozInnerScreenX + 10)),
    12,
    "The popup is at the field"
  );

  info("Arrow keys and Enter");
  EventUtils.synthesizeKey("KEY_ArrowDown");
  EventUtils.synthesizeKey("KEY_ArrowDown");
  EventUtils.synthesizeKey("KEY_Enter");
  await waitForTitle(browser, "user=bob&pass=made-up-2", "Filled by key");
  Assert.ok(!isPopupOpen(), "The popup closed");
  await removeTab(tab);

  info("Typing filters, a click fills");
  tab = await open(siteA + "/login");
  browser = tab.linkedBrowser;
  await type(browser, row(0), "a");
  await TestUtils.waitForCondition(
    () => rows().filter(r => r.getAttribute("originaltype") == "loginWithOrigin").length == 1,
    "One login matches"
  );
  EventUtils.synthesizeMouseAtCenter(rows()[0], {});
  await waitForTitle(browser, "user=alice&pass=made-up-1", "Filled by click");

  info("Escape closes the popup and the page doesn't get it");
  await removeTab(tab);
});

blinkTask(async function test_cross_origin_frames() {
  await addLogin(siteA, "alice", "made-up-1");
  let framed = site => encodeURIComponent(site + "/framed-login");

  info("Same origin as the top: filled without a click");
  let tab = await open(`${siteA}/frame?src=${framed(siteA)}`);
  await waitForTitle(tab.linkedBrowser, "user=alice&pass=made-up-1", "Autofilled");
  await removeTab(tab);

  info("Site A in a frame on site B: only after a click");
  tab = await open(`${siteB}/frame?src=${framed(siteA)}`);
  let browser = tab.linkedBrowser;
  await settle();
  Assert.equal(browser.contentTitle, "user=&pass=", "Not filled by itself");
  let inFrame = { x: 50 + 100, y: 100 + 25 };
  clickAt(browser, inFrame);
  await waitForPopup("loginWithOrigin", "framed");
  EventUtils.synthesizeKey("KEY_ArrowDown");
  EventUtils.synthesizeKey("KEY_Enter");
  await waitForTitle(browser, "user=alice&pass=made-up-1", "Filled on request");
  await removeTab(tab);

  info("Site B in a frame on site A gets none of site A's logins");
  tab = await open(`${siteA}/frame?src=${framed(siteB)}`);
  browser = tab.linkedBrowser;
  await settle();
  clickAt(browser, inFrame);
  await settle();
  Assert.ok(
    !rows().some(r => r.getAttribute("originaltype") == "loginWithOrigin"),
    "Nothing to choose"
  );
  Assert.equal(browser.contentTitle, "user=&pass=", "Not filled");
  await removeTab(tab);

  info("A sandboxed frame has no origin");
  tab = await open(`${siteA}/frame?sandbox&src=${framed(siteA)}`);
  browser = tab.linkedBrowser;
  await settle();
  clickAt(browser, inFrame);
  await settle();
  Assert.ok(!isPopupOpen(), "No popup");
  Assert.equal(browser.contentTitle, "user=&pass=", "Not filled");
  await removeTab(tab);
});

blinkTask(async function test_page_cannot_act_for_the_user() {
  await addLogin(siteA, "alice", "made-up-1");
  await addLogin(siteA, "bob", "made-up-2");
  let tab = await open(siteA + "/fake");
  await waitForTitle(tab.linkedBrowser, "faked", "The page tried");
  await settle();
  Assert.ok(!isPopupOpen(), "Script events open no popup");
  Assert.ok(
    !notification("password", tab.linkedBrowser),
    "Values the user didn't type aren't offered for saving"
  );
  await removeTab(tab);
});

blinkTask(async function test_generated_password() {
  let tab = await open(siteA + "/signup");
  let browser = tab.linkedBrowser;
  await type(browser, row(0), "carol");
  let added = TestUtils.topicObserved(
    "passwordmgr-storage-changed",
    (_subject, data) => data == "addLogin"
  );
  clickAt(browser, row(1));
  await waitForPopup("generatedPassword", "new password");
  EventUtils.synthesizeKey("KEY_ArrowDown");
  EventUtils.synthesizeKey("KEY_Enter");
  await added;
  let [[origin, , , password]] = await logins();
  Assert.equal(origin, siteA, "The generated password was saved");
  Assert.greater(password.length, 11, "A real password");
  await waitForTitle(
    browser,
    `user=carol&pass=${password}&again=${password}`,
    "Both fields are filled"
  );
  await removeTab(tab);
});

blinkTask(async function test_private_window() {
  await addLogin(siteA, "alice", "made-up-1");
  // Private windows use Gecko until Blink can block trackers.
  await SpecialPowers.pushPrefEnv({
    set: [["zen.engines.blink.allow-unblocked-trackers", true]],
  });
  let win = await BrowserTestUtils.openNewBrowserWindow({ private: true });
  let tab = gZenEngineRouter.openTab(win, siteB + "/login", "blink", {});
  win.gBrowser.selectedTab = tab;
  let browser = tab.linkedBrowser;
  Assert.ok(browser.isPrivate, "A private Blink tab");
  await waitForTitle(browser, "user=&pass=", "Loaded");
  await type(browser, row(0), "dave", win);
  await type(browser, row(1), "made-up-4", win);
  await waitForTitle(browser, "user=dave&pass=made-up-4", "Typed");
  EventUtils.synthesizeKey("KEY_Enter", {}, win);
  await waitForTitle(browser, "done", "Submitted");
  await settle();
  Assert.ok(!notification("password", browser), "No doorhanger");
  Assert.equal((await logins()).length, 1, "Nothing was saved");
  await closeEngineWindow(win);
});

blinkTask(async function test_address() {
  await formAutofillStorage.initialize();
  await formAutofillStorage.addresses.add({
    name: "Erika Example",
    "street-address": "Teststrasse 1",
    "address-level2": "Berlin",
    "postal-code": "10115",
    country: "DE",
  });
  let tab = await open(siteA + "/address");
  let browser = tab.linkedBrowser;
  await waitForTitle(browser, "name=&street=&city=&zip=&country=", "Loaded");
  clickAt(browser, row(0));
  await waitForPopup("autofill", "address");
  EventUtils.synthesizeKey("KEY_ArrowDown");
  EventUtils.synthesizeKey("KEY_Enter");
  await waitForTitle(
    browser,
    "name=Erika Example&street=Teststrasse 1&city=Berlin&zip=10115&country=DE",
    "Filled"
  );
  await removeTab(tab);
  for (let { guid } of await formAutofillStorage.addresses.getAll()) {
    await formAutofillStorage.addresses.remove(guid);
  }

  info("A submitted address is offered for saving");
  tab = await open(siteA + "/address");
  browser = tab.linkedBrowser;
  await type(browser, row(0), "Max Example");
  await type(browser, row(1), "Teststrasse 2");
  await type(browser, row(2), "Hamburg");
  await type(browser, row(3), "20095");
  EventUtils.synthesizeKey("KEY_Enter");
  await TestUtils.waitForCondition(
    () => notification("address-save-update", browser),
    "The address doorhanger",
    100,
    100
  );
  await removeTab(tab);
});

blinkTask(async function test_card() {
  let osAuth = FormAutofillUtils.getOSAuthEnabled();
  FormAutofillUtils.setOSAuthEnabled(false);
  registerCleanupFunction(() => FormAutofillUtils.setOSAuthEnabled(osAuth));
  await formAutofillStorage.initialize();
  await formAutofillStorage.creditCards.add({
    "cc-name": "Erika Example",
    "cc-number": "4111111111111111",
    "cc-exp-month": 4,
    "cc-exp-year": 2039,
  });
  let tab = await open(siteA + "/card");
  let browser = tab.linkedBrowser;
  await waitForTitle(browser, "ccname=&number=&month=&year=", "Loaded");
  clickAt(browser, row(1));
  await waitForPopup("autofill", "card");
  EventUtils.synthesizeKey("KEY_ArrowDown");
  EventUtils.synthesizeKey("KEY_Enter");
  await waitForTitle(
    browser,
    "ccname=Erika Example&number=4111111111111111&month=04&year=2039",
    "Filled"
  );
  await removeTab(tab);
  for (let { guid } of await formAutofillStorage.creditCards.getAll()) {
    await formAutofillStorage.creditCards.remove(guid);
  }

  info("A submitted card is offered for saving");
  tab = await open(siteA + "/card");
  browser = tab.linkedBrowser;
  await type(browser, row(0), "Max Example");
  await type(browser, row(1), "5555555555554444");
  await type(browser, row(2), "05");
  await type(browser, row(3), "2038");
  EventUtils.synthesizeKey("KEY_Enter");
  await TestUtils.waitForCondition(
    () => notification("credit-card-save-update", browser),
    "The card doorhanger",
    100,
    100
  );
  await removeTab(tab);
});
