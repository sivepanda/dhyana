/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// The keys of vim navigation that the user can change (ZenVimKeymap), and the
// websites that don't get them (ZenVimSites).

const { EngineSwitch, KEYMAP, gZenVimKeymap } = ChromeUtils.importESModule(
  "resource:///modules/zen/find/ZenVimKeymap.sys.mjs"
);
const { gZenVimSites } = ChromeUtils.importESModule(
  "resource:///modules/zen/find/ZenVimSites.sys.mjs"
);

const stored = () =>
  JSON.parse(Services.prefs.getStringPref(gZenVimKeymap.PREF, "") || "{}");

registerCleanupFunction(() => {
  gZenVimKeymap.resetAll();
  Services.prefs.clearUserPref(gZenVimSites.PREF);
});

add_task(function test_defaults() {
  let all = KEYMAP.flatMap(([, keys]) => Object.keys(keys));
  Assert.equal(new Set(all).size, all.length);
  for (let keys of all) {
    Assert.ok(
      !all.some(other => other !== keys && gZenVimKeymap.doClash(keys, other)),
      `${keys} isn't the beginning of others`
    );
  }
  for (let [name, commands] of gZenVimKeymap.groups) {
    for (let [command, keys] of commands) {
      Assert.deepEqual(keys, gZenVimKeymap.defaultsOf(command), name);
      Assert.ok(!gZenVimKeymap.isChanged(command));
    }
  }
  Assert.deepEqual(gZenVimKeymap.find("g"), { pending: "g" });
  Assert.deepEqual(gZenVimKeymap.find("gg"), { command: "top" });
  Assert.equal(gZenVimKeymap.find("z"), null);
  Assert.equal(gZenVimKeymap.find("j", new Set(["leave"])), null);
  Assert.equal(
    gZenVimKeymap.keysOf("switchEngine").length,
    Number(EngineSwitch.exists)
  );
});

add_task(function test_changes() {
  gZenVimKeymap.set("down", ["m", "<ArrowDown>"]);
  Assert.deepEqual(stored(), { down: ["m", "<ArrowDown>"] }, "Only that");
  Assert.deepEqual(gZenVimKeymap.find("m"), { command: "down" });
  Assert.deepEqual(gZenVimKeymap.find("<ArrowDown>"), { command: "down" });
  Assert.equal(gZenVimKeymap.find("j"), null);
  Assert.equal(gZenVimKeymap.display("<ArrowDown>"), "↓");

  Assert.deepEqual(gZenVimKeymap.clashesOf("reload", "m"), [
    { command: "down", keys: "m" },
  ]);
  Assert.deepEqual(
    gZenVimKeymap.clashesOf("reload", "c").map(({ keys }) => keys),
    ["cw", "cn", "cp"],
    "The beginning of others"
  );
  Assert.deepEqual(gZenVimKeymap.clashesOf("reload", "jk"), []);
  Assert.deepEqual(gZenVimKeymap.clashesOf("reload", "hk"), [
    { command: "left", keys: "h" },
  ]);

  gZenVimKeymap.set("reload", ["m"]);
  Assert.deepEqual(gZenVimKeymap.keysOf("down"), ["<ArrowDown>"], "One less");
  gZenVimKeymap.set("reload", ["c"]);
  Assert.deepEqual(gZenVimKeymap.keysOf("nextSpace"), [], "A default less");
  Assert.ok(gZenVimKeymap.isChanged("nextSpace"));
  Assert.ok(!("nextSpace" in stored()), "Which isn't stored");
  gZenVimKeymap.reset("nextSpace");
  Assert.deepEqual(gZenVimKeymap.keysOf("nextSpace"), ["cn"]);
  Assert.deepEqual(gZenVimKeymap.keysOf("reload"), [], "It lost to a reset");

  gZenVimKeymap.set("down", ["j"]);
  gZenVimKeymap.reset("reload");
  Assert.deepEqual(stored(), {}, "The defaults again");
  Assert.ok(!Services.prefs.prefHasUserValue(gZenVimKeymap.PREF));

  gZenVimKeymap.set("leave", []);
  Assert.deepEqual(
    gZenVimKeymap.find("<Escape>"),
    { command: "leave" },
    "Always"
  );
  gZenVimKeymap.resetAll();
});

add_task(function test_broken_pref() {
  for (let value of ["null", "[1]", '{"down":3}', '{"down":["", "abcd", 1]}']) {
    Services.prefs.setStringPref(gZenVimKeymap.PREF, value);
    Assert.deepEqual(gZenVimKeymap.find("k"), { command: "up" }, value);
  }
  gZenVimKeymap.resetAll();
});

add_task(function test_sites() {
  for (let [text, host] of [
    ["example.com", "example.com"],
    [" https://www.Example.com/path?a ", "example.com"],
    ["*.example.com", "example.com"],
    ["b\u00fccher.example", "xn--bcher-kva.example"],
    ["localhost:8080", "localhost"],
    ["", null],
    ["two words", null],
  ]) {
    Assert.equal(gZenVimSites.parse(text), host, text);
  }
  gZenVimSites.add("example.com");
  gZenVimSites.add("example.com");
  gZenVimSites.add("app.example.org");
  Assert.deepEqual(gZenVimSites.all, ["app.example.org", "example.com"]);
  let entries = url => gZenVimSites.entriesFor(Services.io.newURI(url));
  Assert.deepEqual(entries("https://example.com/"), ["example.com"]);
  Assert.deepEqual(entries("http://a.b.example.com/"), ["example.com"]);
  Assert.deepEqual(entries("https://notexample.com/"), []);
  Assert.deepEqual(entries("https://example.org/"), []);
  Assert.deepEqual(entries("about:config"), []);
  gZenVimSites.removeFor(Services.io.newURI("https://www.example.com"));
  Assert.deepEqual(gZenVimSites.all, ["app.example.org"]);
  gZenVimSites.all = [];
  Assert.ok(!Services.prefs.prefHasUserValue(gZenVimSites.PREF));
});
