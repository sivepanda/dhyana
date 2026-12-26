/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const swap = Cc["@mozilla.org/zen/profile-swap;1"].getService(
  Ci.nsIZenProfileSwap
);

async function makeTarget(name, marker, { inProfile, stagedFiles, previous }) {
  const dir = PathUtils.join(gTempDir, name);
  await IOUtils.makeDirectory(PathUtils.join(dir, "zen-import"));
  const all = [
    [dir, { "compatibility.ini": "kept", ...inProfile }],
    [PathUtils.join(dir, "zen-import", "staged"), stagedFiles ?? {}],
    [PathUtils.join(dir, "zen-import", "previous"), previous ?? {}],
  ];
  for (const [folder, files] of all) {
    for (const [file, content] of Object.entries(files)) {
      await write(folder, file, content);
    }
  }
  if (marker) {
    await write(dir, `zen-import/${marker}`, "");
  }
  return dir;
}

async function contents(dir) {
  const result = {};
  const visit = async (path, name) => {
    for (const child of await IOUtils.getChildren(path, {
      ignoreAbsent: true,
    })) {
      const childName = name + PathUtils.filename(child);
      if ((await IOUtils.stat(child)).type == "directory") {
        if (childName != "zen-import") {
          await visit(child, childName + "/");
        }
      } else {
        result[childName] = await IOUtils.readUTF8(child);
      }
    }
  };
  await visit(dir, "");
  return result;
}

const inside = (dir, name) => contents(PathUtils.join(dir, "zen-import", name));
const has = (dir, marker) =>
  IOUtils.exists(PathUtils.join(dir, "zen-import", marker));
const start = dir => swap.applyPending(fileAt(dir));

const OLD = { "prefs.js": "old", "chrome/a.css": "old", "only-old": "old" };
const NEW = { "prefs.js": "new", "chrome/b.css": "new", "only-new": "new" };
const KEPT = { "compatibility.ini": "kept" };

add_task(async function test_nothing_to_do() {
  const dir = PathUtils.join(gTempDir, "plain");
  await write(dir, "prefs.js", "old");
  ok(!start(dir), "A profile without an import is left alone");

  // Closed in the middle of copying: there is no marker yet.
  const half = await makeTarget("half", null, {
    inProfile: OLD,
    stagedFiles: { "prefs.js": "new" },
  });
  ok(!start(half), "A half copy is not used");
  Assert.deepEqual(
    await contents(half),
    { ...KEPT, ...OLD },
    "Nothing changed"
  );
});

add_task(async function test_swap_and_confirm() {
  const dir = await makeTarget("swap", "ready", {
    inProfile: OLD,
    stagedFiles: NEW,
  });
  ok(start(dir), "The first startup replaces the files");
  Assert.deepEqual(await contents(dir), { ...KEPT, ...NEW }, "All are new");
  Assert.deepEqual(await inside(dir, "previous"), OLD, "The old ones are kept");
  ok(await has(dir, "applied"), "It is waiting for a window");
});

add_task(async function test_interrupted_swap() {
  // Stopped while the old files were moved out.
  const out = await makeTarget("moving-out", "ready", {
    inProfile: { "only-old": "old", "chrome/a.css": "old" },
    stagedFiles: NEW,
    previous: { "prefs.js": "old" },
  });
  ok(start(out), "It goes on");
  Assert.deepEqual(await contents(out), { ...KEPT, ...NEW }, "All are new");
  Assert.deepEqual(await inside(out, "previous"), OLD, "All old ones are kept");

  // Stopped while the new files were moved in.
  const into = await makeTarget("moving-in", "moving-in", {
    inProfile: { "prefs.js": "new" },
    stagedFiles: { "only-new": "new", "chrome/b.css": "new" },
    previous: OLD,
  });
  ok(start(into), "It goes on");
  Assert.deepEqual(await contents(into), { ...KEPT, ...NEW }, "All are new");
  Assert.deepEqual(
    await inside(into, "previous"),
    OLD,
    "All old ones are kept"
  );
});

add_task(async function test_goes_back_when_no_window_opens() {
  const dir = await makeTarget("broken", "applied", {
    inProfile: { ...NEW, "made-at-startup": "new" },
    previous: OLD,
  });
  ok(!start(dir), "The new files get a second chance");
  Assert.equal((await contents(dir))["prefs.js"], "new", "Still the new ones");
  ok(start(dir), "After two starts without a window, the old ones return");
  Assert.deepEqual(await contents(dir), { ...KEPT, ...OLD }, "All are back");
  ok(await has(dir, "reverted"), "It is known what happened");
  ok(!start(dir), "And that was that");
});

add_task(async function test_interrupted_return() {
  const dir = await makeTarget("returning", "rolling-back", {
    // "prefs.js" is back, and a startup in between made a new "only-old".
    inProfile: { "prefs.js": "old", "only-old": "junk" },
    stagedFiles: NEW,
  });
  await write(dir, "zen-import/returning/only-old", "old");
  await write(dir, "zen-import/returning/chrome/a.css", "old");
  ok(start(dir), "It goes on");
  Assert.deepEqual(await contents(dir), { ...KEPT, ...OLD }, "All are back");
});

add_task(async function test_nothing_staged() {
  const dir = await makeTarget("empty", "ready", { inProfile: OLD });
  await IOUtils.remove(PathUtils.join(dir, "zen-import", "staged"), {
    recursive: true,
    ignoreAbsent: true,
  });
  ok(!start(dir), "Without new files, nothing is replaced");
  Assert.deepEqual(await contents(dir), { ...KEPT, ...OLD }, "Nothing changed");
  ok(await has(dir, "failed"), "It is known that it failed");
});

add_task(async function test_confirming_and_undoing() {
  const infoFile = {
    name: "Made up",
    date: Date.now(),
    isFresh: false,
    skipped: [],
  };
  await write(IMPORT_DIR, "info.json", infoFile);
  await write(IMPORT_DIR, "applied", "");
  await write(IMPORT_DIR, "previous/prefs.js", "old");
  await ZenProfileImport.onFirstWindow();
  let status = await ZenProfileImport.getStatus();
  Assert.equal(status.state, "done", "A window confirms the import");
  ok(status.hasPrevious, "The old setup is kept");

  await ZenProfileImport.undo();
  status = await ZenProfileImport.getStatus();
  Assert.equal(status.state, "ready", "The next startup changes back");
  ok(status.isUndo, "It is known to be the way back");
  Assert.equal(
    await IOUtils.readUTF8(staged("prefs.js")),
    "old",
    "The old setup is what is put in place"
  );
  await clearImport();

  await write(IMPORT_DIR, "info.json", { ...infoFile, isFresh: true });
  await write(IMPORT_DIR, "applied", "");
  await write(IMPORT_DIR, "previous/prefs.js", "old");
  await ZenProfileImport.onFirstWindow();
  ok(
    !(await IOUtils.exists(IMPORT_DIR)),
    "An untouched new profile isn't worth keeping"
  );

  await write(IMPORT_DIR, "staged/prefs.js", "half a copy");
  await ZenProfileImport.onFirstWindow();
  ok(!(await IOUtils.exists(IMPORT_DIR)), "Half a copy is removed");

  await write(IMPORT_DIR, "done", "");
  await write(IMPORT_DIR, "previous/prefs.js", "old");
  await ZenProfileImport.deletePrevious();
  ok(!(await IOUtils.exists(IMPORT_DIR)), "The old setup can be deleted");
});
