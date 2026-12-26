/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { ZenProfileImport } = ChromeUtils.importESModule(
  "resource:///modules/zen/ZenProfileImport.sys.mjs"
);
const { Sqlite } = ChromeUtils.importESModule(
  "resource://gre/modules/Sqlite.sys.mjs"
);

const IMPORT_DIR = PathUtils.join(PathUtils.profileDir, "zen-import");

let gTempDir;

add_setup(async () => {
  gTempDir = await IOUtils.createUniqueDirectory(
    PathUtils.tempDir,
    "zen-import-test"
  );
});

registerCleanupFunction(async () => {
  ZenProfileImport.rootsForTesting = [];
  delete ZenProfileImport.restart;
  await IOUtils.remove(IMPORT_DIR, { recursive: true, ignoreAbsent: true });
  await IOUtils.remove(gTempDir, { recursive: true, ignoreAbsent: true });
});

const fileAt = path => {
  const file = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
  file.initWithPath(path);
  return file;
};

async function write(dir, name, content) {
  const path = PathUtils.join(dir, ...name.split("/"));
  await IOUtils.makeDirectory(PathUtils.parent(path));
  if (typeof content == "string") {
    await IOUtils.writeUTF8(path, content);
  } else {
    await IOUtils.writeJSON(path, content, {
      compress: name.endsWith("lz4"),
    });
  }
  return path;
}

async function makeDatabase(dir, name, table) {
  const db = await Sqlite.openConnection({ path: PathUtils.join(dir, name) });
  try {
    await db.execute(`CREATE TABLE ${table} (value TEXT)`);
    await db.execute(`INSERT INTO ${table} VALUES ('from ${name}')`);
  } finally {
    await db.close();
  }
}

async function readDatabase(path, table) {
  const db = await Sqlite.openConnection({ path });
  const rows = await db.execute(`SELECT value FROM ${table}`);
  await db.close();
  return rows.map(row => row.getResultByName("value"));
}

/** A folder that looks like a profile Zen has used, with made-up data. */
async function makeZenProfile(name = "source", prefs = {}) {
  const dir = PathUtils.join(gTempDir, ...name.split("/"));
  await IOUtils.remove(dir, { recursive: true, ignoreAbsent: true });
  await IOUtils.makeDirectory(dir);
  const allPrefs = {
    "browser.migration.version": 100,
    "browser.startup.page": 1,
    "extensions.lastPlatformVersion": Services.appinfo.platformVersion,
    "zen.ui.migration.version": 5,
    "zen.welcome-screen.seen": true,
    ...prefs,
  };
  await write(
    dir,
    "prefs.js",
    "// Mozilla User Preferences\n\n" +
      Object.entries(allPrefs)
        .map(([k, v]) => `user_pref("${k}", ${JSON.stringify(v)});\n`)
        .join("")
  );
  await write(
    dir,
    "compatibility.ini",
    "[Compatibility]\nLastVersion=1.0b_1/1\nLastPlatformDir=/nowhere/zen\n"
  );
  await makeDatabase(dir, "places.sqlite", "places");
  await makeDatabase(dir, "cookies.sqlite", "cookies");
  await makeDatabase(dir, "key4.db", "keys");
  await write(dir, "logins.json", { logins: [{ hostname: "https://a.test" }] });
  await write(dir, "zen-sessions.jsonlz4", { spaces: [{ uuid: "{1}" }] });
  await write(dir, "containers.json", { version: 5, identities: [] });
  await write(dir, "zen-themes.json", {});
  await write(dir, "zen-keyboard-shortcuts.json", { shortcuts: [] });
  await write(dir, "zen-live-folders.jsonlz4", []);
  await write(dir, "a-file-of-a-later-version.json", {});
  await write(dir, "extensions/a@example.com.xpi", "not really a zip");
  await write(dir, "extensions.json", {
    addons: [
      {
        id: "a@example.com",
        path: PathUtils.join(dir, "extensions", "a@example.com.xpi"),
      },
    ],
  });
  await write(dir, "storage/default/https+++a.test/ls/data.sqlite", "x");
  await write(dir, "chrome/userChrome.css", "#a {}");
  await write(dir, "chrome/zen-themes/one/chrome.css", "#b {}");
  // What stays behind.
  await write(dir, "signedInUser.json", { accountData: {} });
  await write(dir, "weave/failed/tabs.json", {});
  await write(dir, "addonStartup.json.lz4", {});
  await write(dir, "startupCache/startupCache.8.little", "x");
  await write(dir, "datareporting/state.json", {});
  await write(dir, "places.sqlite-shm", "x");
  await write(dir, ".parentlock", "");
  return dir;
}

/** Everything in a folder, with contents and times, to compare it. */
async function snapshot(dir) {
  const entries = {};
  const visit = async (path, name) => {
    for (const child of await IOUtils.getChildren(path)) {
      const childName = `${name}/${PathUtils.filename(child)}`;
      const file = fileAt(child);
      if (file.isSymlink()) {
        entries[childName] = `-> ${file.target}`;
        continue;
      }
      const info = await IOUtils.stat(child);
      if (info.type == "directory") {
        entries[childName] = `directory ${info.lastModified}`;
        await visit(child, childName);
      } else {
        const hash =
          info.permissions & 0o400
            ? await IOUtils.computeHexDigest(child, "sha256")
            : "unreadable";
        entries[childName] =
          `${hash} ${info.lastModified} ${info.permissions.toString(8)}`;
      }
    }
  };
  await visit(dir, "");
  return entries;
}

const staged = (...parts) => PathUtils.join(IMPORT_DIR, "staged", ...parts);
const isReady = () => IOUtils.exists(PathUtils.join(IMPORT_DIR, "ready"));

async function clearImport() {
  await IOUtils.remove(IMPORT_DIR, { recursive: true, ignoreAbsent: true });
}

/** Expects an import to be refused without leaving anything behind. */
async function assertRefused(options, code, message) {
  await Assert.rejects(
    ZenProfileImport.import(options),
    ex => ex.code == code,
    `${message}: ${code}`
  );
  ok(!(await isReady()), `${message}: the next startup changes nothing`);
  ok(!(await IOUtils.exists(staged())), `${message}: no half copy is left`);
}
