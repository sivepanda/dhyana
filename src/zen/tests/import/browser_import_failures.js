/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { Subprocess } = ChromeUtils.importESModule(
  "resource://gre/modules/Subprocess.sys.mjs"
);

async function run(command, ...args) {
  const process = await Subprocess.call({
    command: await Subprocess.pathSearch(command),
    arguments: args,
  });
  return (await process.wait()).exitCode;
}

async function link(target, path) {
  Assert.equal(await run("ln", "-s", target, path), 0, `Linked ${path}`);
}

add_task(async function test_refuses_what_it_cant_read() {
  const nothing = PathUtils.join(gTempDir, "nothing");
  await IOUtils.makeDirectory(nothing);
  await assertRefused({ path: nothing }, "not-a-profile", "An empty folder");

  await write(nothing, "prefs.js", 'user_pref("browser.startup.page", 3);\n');
  await assertRefused({ path: nothing }, "not-a-profile", "Another browser");

  await assertRefused(
    { path: PathUtils.profileDir },
    "same-profile",
    "The profile in use"
  );

  const [major] = Services.appinfo.platformVersion.split(".");
  await assertRefused(
    {
      path: await makeZenProfile("newer-firefox", {
        "extensions.lastPlatformVersion": `${Number(major) + 1}.0`,
      }),
    },
    "newer",
    "A newer Firefox version"
  );
  await assertRefused(
    {
      path: await makeZenProfile("newer-zen", {
        "zen.ui.migration.version": 1000,
      }),
    },
    "newer",
    "Newer data of Zen"
  );
  await SpecialPowers.pushPrefEnv({
    set: [["browser.migration.version", 185]],
  });
  await assertRefused(
    {
      path: await makeZenProfile("newer-data", {
        "browser.migration.version": 186,
      }),
    },
    "newer",
    "Newer data of Firefox"
  );
  await ZenProfileImport.check(
    await makeZenProfile("bug-fix", {
      "extensions.lastPlatformVersion": `${major}.99.99`,
    })
  );
  ok(true, "A bug fix release ahead is fine");

  const encrypted = await makeZenProfile("encrypted");
  await write(encrypted, "places.sqlite", "0123456789abcdef0123456789abcdef");
  await assertRefused({ path: encrypted }, "encrypted", "Encrypted databases");
});

add_task(async function test_keeps_the_way_back_when_it_fails() {
  await write(IMPORT_DIR, "previous/prefs.js", "old");
  await write(IMPORT_DIR, "done", "");
  await assertRefused(
    { path: PathUtils.join(gTempDir, "nothing") },
    "not-a-profile",
    "With an earlier import"
  );
  ok(
    (await ZenProfileImport.getStatus()).hasPrevious,
    "The setup from before the earlier import is still there"
  );
  await clearImport();
});

add_task(async function test_unreadable_file() {
  const source = await makeZenProfile("unreadable");
  const path = PathUtils.join(source, "logins.json");
  await IOUtils.setPermissions(path, 0o000);
  if ((await run("cat", path)) == 0) {
    info("Running as root, which can read everything");
    return;
  }
  const before = await snapshot(source);
  await Assert.rejects(
    ZenProfileImport.import({ path: source }),
    ex => ex.code == "unreadable" && ex.file == "logins.json",
    "The file that can't be read is named"
  );
  ok(!(await isReady()), "The next startup changes nothing");
  Assert.deepEqual(await snapshot(source), before, "The source is unchanged");
  await IOUtils.setPermissions(path, 0o600);
});

add_task(async function test_disk_full() {
  const source = await makeZenProfile("huge");
  // A file with a hole in it takes no space, but its copy could.
  const size = fileAt(PathUtils.profileDir).diskSpaceAvailable + 2 ** 30;
  Assert.equal(
    await run("truncate", "-s", String(size), PathUtils.join(source, "huge")),
    0,
    "Made a file that is larger than the disk"
  );
  await assertRefused({ path: source }, "disk-full", "Not enough space");
});

add_task(async function test_read_only_target() {
  await clearImport();
  await IOUtils.makeDirectory(IMPORT_DIR);
  await IOUtils.setPermissions(IMPORT_DIR, 0o500);
  try {
    if ((await run("touch", PathUtils.join(IMPORT_DIR, "x"))) == 0) {
      info("Running as root, which can write everywhere");
      return;
    }
    await assertRefused(
      { path: await makeZenProfile("fine") },
      "not-writable",
      "A read-only profile"
    );
  } finally {
    await IOUtils.setPermissions(IMPORT_DIR, 0o700);
    await clearImport();
  }
});

add_task(async function test_links() {
  const source = await makeZenProfile("links");
  const dotfiles = PathUtils.join(gTempDir, "dotfiles");
  await write(dotfiles, "css/user.css", "#linked {}");
  const userJs = await write(dotfiles, "user.js", "// mine\n");
  await IOUtils.setPermissions(userJs, 0o444);
  await link(PathUtils.join(dotfiles, "css"), PathUtils.join(source, "css"));
  await link(userJs, PathUtils.join(source, "user.js"));
  await link("/nowhere/at/all", PathUtils.join(source, "dangling"));
  await link(source, PathUtils.join(source, "chrome", "round"));
  // What a running browser leaves when it crashes.
  await link("127.0.1.1:+1", PathUtils.join(source, "lock"));
  Assert.equal(
    await run("mkfifo", PathUtils.join(source, "pipe")),
    0,
    "Made a pipe"
  );

  const { skipped } = await ZenProfileImport.import({ path: source });
  Assert.deepEqual(
    skipped.sort(),
    ["chrome/round", "dangling"],
    "Links that can't be copied are named"
  );
  ok(!(await IOUtils.exists(staged("pipe"))), "Pipes are left out");
  ok(!fileAt(staged("css")).isSymlink(), "A linked folder is now a real one");
  Assert.equal(
    await IOUtils.readUTF8(staged("css", "user.css")),
    "#linked {}",
    "It has the files"
  );
  ok(!fileAt(staged("user.js")).isSymlink(), "A linked file is a real one");
  Assert.equal(
    (await IOUtils.stat(staged("user.js"))).permissions & 0o600,
    0o600,
    "A read-only file can be changed in the copy"
  );
  Assert.equal(
    (await IOUtils.stat(userJs)).permissions,
    0o444,
    "The original stays read-only"
  );
  await clearImport();
});

add_task(async function test_waits_for_zen_to_close() {
  const source = await makeZenProfile("open");
  ok(!ZenProfileImport.isInUse(source), "Nobody uses it yet");
  // Python's lockf is the same kind of lock as the browser's.
  const holder = await Subprocess.call({
    command: await Subprocess.pathSearch("python3"),
    arguments: [
      "-c",
      "import fcntl, sys\n" +
        "f = open(sys.argv[1], 'w')\n" +
        "fcntl.lockf(f, fcntl.LOCK_EX)\n" +
        "print('locked', flush=True)\n" +
        "sys.stdin.read()\n",
      PathUtils.join(source, ".parentlock"),
    ],
  });
  Assert.equal(
    (await holder.stdout.readString()).trim(),
    "locked",
    "Another process has the profile open"
  );
  const before = await snapshot(source);
  ok(ZenProfileImport.isInUse(source), "It is seen to be in use");
  Assert.deepEqual(await snapshot(source), before, "Looking changes nothing");

  const controller = new AbortController();
  await Assert.rejects(
    ZenProfileImport.import({
      path: source,
      signal: controller.signal,
      onProgress: ({ phase }) => {
        Assert.equal(phase, "waiting", "Nothing is copied while it is open");
        controller.abort();
      },
    }),
    ex => ex.code == "cancelled",
    "Waiting can be cancelled"
  );
  ok(!(await isReady()), "Cancelling leaves nothing to put in place");

  const phases = [];
  await ZenProfileImport.import({
    path: source,
    onProgress: ({ phase }) => {
      if (phases.at(-1) != phase) {
        phases.push(phase);
      }
      if (phase == "waiting") {
        holder.stdin.close();
      }
    },
  });
  await holder.wait();
  Assert.deepEqual(
    phases,
    ["waiting", "copying", "ready"],
    "It goes on by itself once Zen is closed"
  );
  await clearImport();
});

add_task(async function test_source_that_changes() {
  const source = await makeZenProfile("changing");
  let count = 0;
  let pending = null;
  await ZenProfileImport.import({
    path: source,
    onProgress: ({ phase, progress }) => {
      if (phase == "copying" && progress == 0 && !count++) {
        pending = write(source, "zen-sessions.jsonlz4", { spaces: [1, 2, 3] });
      }
    },
  });
  await pending;
  Assert.deepEqual(
    await IOUtils.read(staged("zen-sessions.jsonlz4")),
    await IOUtils.read(PathUtils.join(source, "zen-sessions.jsonlz4")),
    "A change while copying ends up in the copy"
  );
  await clearImport();
});

add_task(async function test_cancel_while_copying() {
  const controller = new AbortController();
  await assertRefused(
    {
      path: await makeZenProfile("cancelled"),
      signal: controller.signal,
      onProgress: ({ progress }) => {
        if (progress > 0) {
          controller.abort();
        }
      },
    },
    "cancelled",
    "Cancelled in the middle"
  );
});
