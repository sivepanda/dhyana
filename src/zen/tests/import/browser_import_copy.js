/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

add_task(async function test_copies_everything_but_caches() {
  const source = await makeZenProfile("copy", {
    "services.sync.username": "someone@example.com",
  });
  const before = await snapshot(source);
  const phases = [];
  let last = 0;
  const { skipped } = await ZenProfileImport.import({
    path: source,
    name: "Made up",
    onProgress({ phase, progress }) {
      if (phases.at(-1) != phase) {
        phases.push(phase);
        last = 0;
      }
      Assert.greaterOrEqual(progress, last, "Progress only goes up");
      last = progress;
    },
  });
  Assert.deepEqual(phases, ["copying", "ready"], "The phases are reported");
  Assert.equal(last, 1, "It ends at 100%");
  Assert.deepEqual(skipped, [], "Nothing was left out");
  Assert.deepEqual(
    await snapshot(source),
    before,
    "The profile that was imported is exactly as it was"
  );
  ok(await isReady(), "The next startup puts the copy in place");

  const excluded = [
    ".parentlock",
    "addonStartup.json.lz4",
    "compatibility.ini",
    "datareporting",
    "places.sqlite-shm",
    "signedInUser.json",
    "startupCache",
    "weave",
  ];
  const names = async dir =>
    (await IOUtils.getChildren(dir)).map(path => PathUtils.filename(path));
  Assert.deepEqual(
    (await names(staged())).sort(),
    (await names(source)).filter(name => !excluded.includes(name)).sort(),
    "Everything else at the top is copied, known or not"
  );
  for (const name of [
    "chrome/userChrome.css",
    "chrome/zen-themes/one/chrome.css",
    "storage/default/https+++a.test/ls/data.sqlite",
    "extensions/a@example.com.xpi",
    "logins.json",
    "zen-sessions.jsonlz4",
    "places.sqlite",
    "key4.db",
  ]) {
    Assert.deepEqual(
      await IOUtils.read(staged(...name.split("/"))),
      await IOUtils.read(PathUtils.join(source, ...name.split("/"))),
      `${name} is the same`
    );
  }
  Assert.deepEqual(
    await readDatabase(staged("places.sqlite"), "places"),
    ["from places.sqlite"],
    "The database can be opened"
  );
  Assert.equal(
    (await IOUtils.readJSON(staged("extensions.json"))).addons[0].path,
    PathUtils.join(PathUtils.profileDir, "extensions", "a@example.com.xpi"),
    "Add-ons are looked for in this profile"
  );
  const status = await ZenProfileImport.getStatus();
  Assert.equal(status.state, "ready", "The status says it is waiting");
  ok(status.wasSignedIn, "It is known that there was an account");
  await clearImport();
});

add_task(async function test_copies_the_log_of_a_crashed_browser() {
  const source = await makeZenProfile("wal");
  const path = PathUtils.join(source, "history.sqlite");
  const db = await Sqlite.openConnection({ path });
  await db.execute("PRAGMA journal_mode = WAL");
  await db.execute("PRAGMA wal_autocheckpoint = 0");
  await db.execute("CREATE TABLE history (value TEXT)");
  await db.execute("INSERT INTO history VALUES ('only in the log')");
  // Copied while it is open, which is how a crash leaves it.
  const crashed = await makeZenProfile("crashed");
  for (const suffix of ["", "-wal"]) {
    await IOUtils.copy(
      path + suffix,
      PathUtils.join(crashed, "history.sqlite" + suffix)
    );
  }
  await db.close();

  await ZenProfileImport.import({ path: crashed });
  Assert.deepEqual(
    await readDatabase(staged("history.sqlite"), "history"),
    ["only in the log"],
    "What was only in the database's log is there"
  );
  await clearImport();
});

add_task(
  { skip_if: () => AppConstants.platform == "win" },
  function test_prefs() {
    const lines = [
      "// Mozilla User Preferences",
      'user_pref("browser.startup.page", 3);',
      'user_pref("a.path", "/home/a/.zen/one/chrome");',
      'user_pref("a.path.like.it", "/home/a/.zen/one-more/chrome");',
      'user_pref("a.url", "file:///home/a/.zen/one/chrome/a.css");',
      'user_pref("a.json", "{\\"path\\":\\"/home/a/.zen/one\\"}");',
      'user_pref("a.windows", "C:\\\\Users\\\\a");',
      'user_pref("a.\\"quoted\\".name", "x");',
      'user_pref("broken.utf8", "\xff\xc3");',
      'user_pref("dom.push.userAgentID", "0123");',
      'user_pref("extensions.lastAppVersion", "1.0");',
      'user_pref("identity.fxaccounts.account.device.name", "Laptop");',
      'user_pref("identity.fxaccounts.enabled", false);',
      'user_pref("services.sync.client.GUID", "abc");',
      'user_pref("services.sync.engine.passwords", false);',
      'user_pref("services.sync.username", "someone@example.com");',
      'user_pref("toolkit.profiles.storeID", "abc");',
      'user_pref("zen.session-store.last-build-id", "1");',
      'user_pref("zen.welcome-screen.seen", false);',
      "",
    ];
    const result = ZenProfileImport.convertPrefs(
      lines.join("\n"),
      ["/home/a/.zen/one"],
      "/home/a/.dhyana/two"
    );
    for (const kept of [
      lines[0],
      lines[1],
      'user_pref("a.path", "/home/a/.dhyana/two/chrome");',
      lines[3],
      'user_pref("a.url", "file:///home/a/.dhyana/two/chrome/a.css");',
      'user_pref("a.json", "{\\"path\\":\\"/home/a/.dhyana/two\\"}");',
      lines[6],
      lines[7],
      lines[8],
      'user_pref("identity.fxaccounts.enabled", false);',
      'user_pref("services.sync.engine.passwords", false);',
      'user_pref("zen.welcome-screen.seen", true);',
      'user_pref("browser.sessionstore.resume_session_once", true);',
    ]) {
      ok(result.includes(kept + "\n"), `Has ${kept}`);
    }
    for (const dropped of [
      "userAgentID",
      '"1.0"',
      "Laptop",
      "GUID",
      "services.sync.username",
      "storeID",
      "session-store.last-build-id",
      'seen", false',
    ]) {
      ok(!result.includes(dropped), `Doesn't have ${dropped}`);
    }
  }
);

add_task(async function test_finds_profiles() {
  const root = PathUtils.join(gTempDir, "root");
  const used = await makeZenProfile("root/Profiles/used");
  const older = await makeZenProfile("elsewhere");
  await IOUtils.setModificationTime(
    PathUtils.join(older, "prefs.js"),
    Date.now() - 1000000
  );
  const ours = await makeZenProfile("root/ours");
  await IOUtils.writeUTF8(
    PathUtils.join(ours, "compatibility.ini"),
    `[Compatibility]\nLastPlatformDir=${
      Services.dirsvc.get("GreD", Ci.nsIFile).persistentDescriptor
    }\n`
  );
  await IOUtils.makeDirectory(PathUtils.join(root, "never-used"));
  const section = (index, name, path, isRelative = 1) =>
    `[Profile${index}]\nName=${name}\nIsRelative=${isRelative}\nPath=${path}\n\n`;
  await write(
    root,
    "profiles.ini",
    section(0, "Older", fileAt(older).persistentDescriptor, 0) +
      section(1, "Used", "Profiles/used") +
      section(2, "Never used", "never-used") +
      section(3, "Gone", "gone") +
      section(4, "Ours", "ours") +
      "[General]\nStartWithLastProfile=1\n"
  );
  const before = await snapshot(root);
  ZenProfileImport.rootsForTesting = [root, PathUtils.join(gTempDir, "none")];
  const profiles = await ZenProfileImport.getProfiles();
  Assert.deepEqual(
    profiles.map(({ name, path }) => [name, path]),
    [
      ["Used", used],
      ["Older", older],
    ],
    "Zen's used profiles are found, the last used one first"
  );
  Assert.deepEqual(
    (await ZenProfileImport.getProfilesIn(root)).map(({ name }) => name),
    ["Used", "Older"],
    "The folder with all profiles can be chosen by hand"
  );
  Assert.deepEqual(
    (await ZenProfileImport.getProfilesIn(used)).map(({ path }) => path),
    [used],
    "So can the folder of one profile"
  );
  Assert.deepEqual(await snapshot(root), before, "Looking changes nothing");
  ZenProfileImport.rootsForTesting = [];
});
