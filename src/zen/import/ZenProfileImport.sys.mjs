/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Brings over a whole Zen profile: every file in it is copied, apart from
 * caches and what belongs to one installation or one device.
 *
 * The copy is made next to the profile's own files, in "zen-import/staged",
 * while the browser runs. The next startup puts it in place before anything
 * has opened a file (see ZenProfileSwap.h), and keeps what was there before in
 * "zen-import/previous". The profile that is copied is only ever read.
 */

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  AppConstants: "resource://gre/modules/AppConstants.sys.mjs",
  BrowserWindowTracker: "resource:///modules/BrowserWindowTracker.sys.mjs",
  clearTimeout: "resource://gre/modules/Timer.sys.mjs",
  gZenUIMigration: "resource:///modules/ZenUIMigration.sys.mjs",
  setTimeout: "resource://gre/modules/Timer.sys.mjs",
});

const IMPORT_DIR = "zen-import";
const INFO_FILE = "info.json";
const CHANGED_TOPIC = "zen-profile-import-changed";
const IN_USE_POLL_MS = 1000;
const MAX_ATTEMPTS = 3;
const MAX_DEPTH = 64;
const COPIES_AT_ONCE = 8;
// Left free on the disk, for what the browser itself still has to write.
const SPARE_BYTES = 100 * 1024 * 1024;

const MARKERS = [
  "ready",
  "moving-in",
  "applied",
  "applied-again",
  "rolling-back",
  "reverted",
  "failed",
  "done",
];

/**
 * What is not copied from the top of the profile. Everything else is, so that
 * a file this version doesn't know about isn't lost silently.
 */
const EXCLUDED = new Set([
  // Locks, and which build last ran there.
  "lock",
  ".parentlock",
  "parent.lock",
  "compatibility.ini",
  // Our own folder, if that profile was itself an import.
  IMPORT_DIR,
  // Caches. They are made again.
  "cache2",
  "startupcache",
  "offlinecache",
  "thumbnails",
  "shader-cache",
  "jumplistcache",
  "safebrowsing",
  "safebrowsing-updating",
  // Has the add-ons' absolute paths, and is made again from extensions.json.
  "addonstartup.json.lz4",
  // Crashes and telemetry of the other installation.
  "crashes",
  "minidumps",
  "datareporting",
  "saved-telemetry-pings",
  // The signed-in account, and what sync remembers about this device. Two
  // browsers must not be the same device of an account.
  "signedinuser.json",
  "weave",
]);
const EXCLUDED_PATTERNS = [
  /^telemetry\..*\.txt$/,
  // Rebuilt from the database and its log. A stale one can't be used.
  /\.sqlite-shm$/,
  /\.db-shm$/,
];

/** Prefs that are about one installation, one device or one run. */
const DROPPED_PREFS = new Set([
  // Without it, all tabs are restored once instead of only the pinned ones.
  "zen.session-store.last-build-id",
  "browser.sessionstore.upgradeBackup.latestBuildID",
  "extensions.lastAppBuildId",
  "toolkit.startup.last_success",
  "toolkit.startup.recent_crashes",
  // The push server knows a browser by this. Sites subscribe again.
  "dom.push.userAgentID",
  "app.normandy.user_id",
  "browser.newtabpage.activity-stream.impressionId",
]);
const DROPPED_PREF_PREFIXES = [
  "toolkit.telemetry.cached",
  // The group of profiles the other one may be part of.
  "toolkit.profiles.",
  "browser.profiles.",
  "identity.fxaccounts.account.",
  "identity.fxaccounts.commands.",
  "services.sync.",
];
/** What the user has chosen about sync, for when they sign in again. */
const KEPT_PREF_PREFIXES = [
  "services.sync.engine.",
  "services.sync.prefs.sync.",
  "services.sync.declinedEngines",
];

const PREF_LINE = /^user_pref\("((?:[^"\\]|\\.)*)",\s*(.*)\);\s*$/;

/** Files with absolute paths into the profile, besides prefs.js. */
const FILES_WITH_PATHS = ["extensions.json", "pkcs11.txt"];

/**
 * An import that can't be done. `code` is one of: not-a-profile, same-profile,
 * newer, encrypted, unreadable, disk-full, not-writable, source-changed,
 * profile-list, cancelled, unknown.
 */
export class ZenImportError extends Error {
  constructor(code, { file, cause } = {}) {
    super(`Can't import the profile: ${code}`, { cause });
    this.name = "ZenImportError";
    this.code = code;
    this.file = file;
  }
}

const profileSwap = () =>
  Cc["@mozilla.org/zen/profile-swap;1"].getService(Ci.nsIZenProfileSwap);

function getFile(path) {
  const file = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
  file.initWithPath(path);
  return file;
}

/** @returns {string} The path with all links in it followed. */
function resolvePath(path) {
  try {
    const file = getFile(path);
    file.normalize();
    return file.path;
  } catch {
    return path;
  }
}

function isInside(path, dir) {
  const separator = lazy.AppConstants.platform == "win" ? "\\" : "/";
  return path == dir || path.startsWith(dir + separator);
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw new ZenImportError("cancelled");
  }
}

function sleep(ms, signal) {
  return new Promise(resolve => {
    const timer = lazy.setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        lazy.clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
  });
}

const latin1 = {
  // Files with paths are handled byte by byte: a pref with broken UTF-8 has to
  // come out as it went in.
  decode(bytes) {
    let text = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return text;
  },
  encode(text) {
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) {
      bytes[i] = text.charCodeAt(i);
    }
    return bytes;
  },
  fromString(string) {
    return latin1.decode(new TextEncoder().encode(string));
  },
  toString(text) {
    return new TextDecoder().decode(latin1.encode(text));
  },
};

/**
 * Replaces the folder of one profile by another in the text of a file, however
 * it is written there: as a path, escaped once or twice, or as a file: URL.
 *
 * @param {string} text Bytes, one per character
 * @param {string[]} fromPaths
 * @param {string} toPath
 * @returns {string}
 */
function replaceProfilePath(text, fromPaths, toPath) {
  const forms = path => {
    const escaped = path.replaceAll("\\", "\\\\");
    return [
      escaped.replaceAll("\\", "\\\\"),
      escaped,
      path,
      Services.io.newFileURI(getFile(path)).spec.replace(/\/$/, ""),
    ].map(latin1.fromString);
  };
  const to = forms(toPath);
  for (const fromPath of new Set(fromPaths)) {
    for (const [index, form] of forms(fromPath).entries()) {
      // Not when it is only the start of another folder's name.
      const pattern = new RegExp(
        form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?=[/\\\\\"',;!\\s]|$)",
        "g"
      );
      text = text.replace(pattern, () => to[index]);
    }
  }
  return text;
}

class nsZenProfileImport {
  ImportError = ZenImportError;
  CHANGED_TOPIC = CHANGED_TOPIC;

  rootsForTesting = [];

  #running = false;

  get isRunning() {
    return this.#running;
  }

  /* Finding profiles */

  /** @returns {string[]} The folders where Zen keeps its profiles.ini. */
  get #roots() {
    if (Cu.isInAutomation) {
      // Tests must never look at the profiles of whoever runs them.
      return this.rootsForTesting;
    }
    const home = Services.dirsvc.get("Home", Ci.nsIFile).path;
    switch (lazy.AppConstants.platform) {
      case "win":
        return [
          PathUtils.join(
            Services.dirsvc.get("AppData", Ci.nsIFile).path,
            "zen"
          ),
        ];
      case "macosx":
        return [PathUtils.join(home, "Library", "Application Support", "zen")];
    }
    const config =
      Services.env.get("XDG_CONFIG_HOME") || PathUtils.join(home, ".config");
    const roots = [PathUtils.join(home, ".zen")];
    if (PathUtils.isAbsolute(config)) {
      roots.push(PathUtils.join(config, "zen"));
    }
    for (const id of ["app.zen_browser.zen", "io.github.zen_browser.zen"]) {
      const data = PathUtils.join(home, ".var", "app", id);
      roots.push(
        PathUtils.join(data, ".zen"),
        PathUtils.join(data, "config", "zen")
      );
    }
    return roots;
  }

  /**
   * Zen's profiles on this computer, the last used one first.
   *
   * @returns {Promise<{path: string, name: string, lastUsed: number}[]>}
   */
  async getProfiles() {
    const lists = await Promise.all(
      this.#roots.map(root => this.#getProfilesOf(root))
    );
    const seen = new Set();
    return lists
      .flat()
      .filter(({ path }) => {
        const resolved = resolvePath(path);
        return !seen.has(resolved) && seen.add(resolved);
      })
      .sort((a, b) => b.lastUsed - a.lastUsed);
  }

  /**
   * The profiles to offer for a folder that was picked by hand: the folder
   * itself, or those listed in it when it is where Zen keeps them all.
   * Whether the folder is a profile is only found out by check().
   *
   * @param {string} path
   */
  async getProfilesIn(path) {
    const profiles = await this.#getProfilesOf(path);
    return profiles.length
      ? profiles.sort((a, b) => b.lastUsed - a.lastUsed)
      : [{ path, name: PathUtils.filename(path), lastUsed: 0 }];
  }

  async #getProfilesOf(root) {
    const iniPath = PathUtils.join(root, "profiles.ini");
    try {
      if (!(await IOUtils.exists(iniPath))) {
        return [];
      }
    } catch {
      return [];
    }
    const profiles = [];
    try {
      const ini = Cc["@mozilla.org/xpcom/ini-parser-factory;1"]
        .getService(Ci.nsIINIParserFactory)
        .createINIParser(getFile(iniPath));
      for (const section of ini.getSections()) {
        if (!/^Profile\d+$/.test(section)) {
          continue;
        }
        try {
          const name = ini.getString(section, "Name");
          const file = Cc["@mozilla.org/file/local;1"].createInstance(
            Ci.nsIFile
          );
          if (ini.getString(section, "IsRelative") == "1") {
            file.setRelativeDescriptor(
              getFile(root),
              ini.getString(section, "Path")
            );
          } else {
            file.persistentDescriptor = ini.getString(section, "Path");
          }
          profiles.push({ name, path: file.path });
        } catch (ex) {
          console.error(`Could not read ${section} of ${iniPath}`, ex);
        }
      }
    } catch (ex) {
      console.error(`Could not read ${iniPath}`, ex);
    }

    const usable = await Promise.all(
      profiles.map(async profile => {
        try {
          if (
            isInside(resolvePath(profile.path), this.#ownPath) ||
            this.#wasLastUsedByUs(profile.path)
          ) {
            return null;
          }
          const { lastModified } = await IOUtils.stat(
            PathUtils.join(profile.path, "prefs.js")
          );
          return { ...profile, lastUsed: lastModified };
        } catch {
          // Never used, or not there any more.
          return null;
        }
      })
    );
    return usable.filter(Boolean);
  }

  get #ownPath() {
    return resolvePath(PathUtils.profileDir);
  }

  /** Both browsers keep their profiles in the same place and list. */
  #wasLastUsedByUs(path) {
    try {
      const dir = Cc["@mozilla.org/xpcom/ini-parser-factory;1"]
        .getService(Ci.nsIINIParserFactory)
        .createINIParser(getFile(PathUtils.join(path, "compatibility.ini")))
        .getString("Compatibility", "LastPlatformDir");
      const file = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
      file.persistentDescriptor = dir;
      return file.equals(Services.dirsvc.get("GreD", Ci.nsIFile));
    } catch {
      return false;
    }
  }

  /* Checking a profile */

  isInUse(path) {
    try {
      return profileSwap().isInUse(getFile(path));
    } catch (ex) {
      throw new ZenImportError("unreadable", {
        file: ".parentlock",
        cause: ex,
      });
    }
  }

  /**
   * Whether a profile can be imported at all. A Zen that is open is no reason
   * against it: the import waits for it to be closed.
   *
   * @param {string} path
   * @throws {ZenImportError}
   */
  async check(path) {
    const source = resolvePath(path);
    if (isInside(source, this.#ownPath) || isInside(this.#ownPath, source)) {
      throw new ZenImportError("same-profile");
    }

    let prefs;
    try {
      prefs = await this.#readPrefs(PathUtils.join(path, "prefs.js"));
    } catch (ex) {
      if (DOMException.isInstance(ex) && ex.name == "NotFoundError") {
        throw new ZenImportError("not-a-profile");
      }
      throw new ZenImportError("unreadable", { file: "prefs.js", cause: ex });
    }
    if (![...prefs.keys()].some(name => name.startsWith("zen."))) {
      throw new ZenImportError("not-a-profile");
    }
    if (this.#isNewer(prefs)) {
      throw new ZenImportError("newer");
    }
    if (await this.#isEncrypted(path)) {
      throw new ZenImportError("encrypted");
    }
    return { wasSignedIn: prefs.has("services.sync.username") };
  }

  async #readPrefs(path) {
    const prefs = new Map();
    for (const line of latin1.decode(await IOUtils.read(path)).split("\n")) {
      const match = PREF_LINE.exec(line);
      if (match) {
        prefs.set(match[1], match[2]);
      }
    }
    return prefs;
  }

  /**
   * Data only goes forward: what a newer version has converted can't be read
   * by this one. The formats change with Firefox's major versions, and with
   * the two counters of the conversions that were done. A Zen that is only a
   * bug fix release ahead has the same formats.
   */
  #isNewer(prefs) {
    const string = name => prefs.get(name)?.replace(/^"|"$/g, "");
    const major = version => parseInt(version, 10) || 0;
    const firefox =
      string("extensions.lastPlatformVersion") ??
      string("browser.startup.homepage_override.mstone");
    if (major(firefox) > major(Services.appinfo.platformVersion)) {
      return true;
    }
    if (
      major(prefs.get("zen.ui.migration.version")) >
      lazy.gZenUIMigration.MIGRATION_VERSION
    ) {
      return true;
    }
    const ours = Services.prefs.getIntPref("browser.migration.version", 0);
    return ours > 0 && major(prefs.get("browser.migration.version")) > ours;
  }

  /** Startup refuses a profile with encrypted databases, so never make one. */
  async #isEncrypted(path) {
    const magic = "SQLite format 3\0";
    for (const name of ["places.sqlite", "cookies.sqlite"]) {
      try {
        const bytes = await IOUtils.read(PathUtils.join(path, name), {
          maxBytes: magic.length,
        });
        if (bytes.length && latin1.decode(bytes) != magic) {
          return true;
        }
      } catch {
        // Not there. An unreadable one is found when it is copied.
      }
    }
    return false;
  }

  /* For the pages that offer an import */

  /**
   * Lets the user pick a profile's folder.
   *
   * @param {Window} win
   * @returns {Promise<?object[]>} See getProfilesIn. Null when nothing was
   *   picked.
   */
  async pickFolder(win) {
    const picker = Cc["@mozilla.org/filepicker;1"].createInstance(
      Ci.nsIFilePicker
    );
    const l10n = new Localization(["browser/zen-import.ftl"]);
    picker.init(
      win.browsingContext,
      await l10n.formatValue("zen-import-folder-picker"),
      Ci.nsIFilePicker.modeGetFolder
    );
    const result = await new Promise(resolve => picker.open(resolve));
    return result == Ci.nsIFilePicker.returnOK
      ? this.getProfilesIn(picker.file.path)
      : null;
  }

  /** @returns {[string, object]} The message for a failed import. */
  getErrorL10n(error) {
    const code = error instanceof ZenImportError ? error.code : "unknown";
    return [`zen-import-error-${code}`, { file: error.file ?? "" }];
  }

  /* Importing */

  /**
   * Copies a profile and prepares it for the next startup.
   *
   * @param {object} options
   * @param {string} options.path The profile to copy
   * @param {string} [options.name] What it is called
   * @param {boolean} [options.isFresh] Nothing in this profile is worth keeping
   * @param {boolean} [options.toNewProfile] Leave this profile alone and make
   *   another one
   * @param {Function} [options.onProgress] Called with `{ phase, progress }`,
   *   the phase being "waiting" (for Zen to be closed), "copying" or "ready"
   * @param {AbortSignal} [options.signal]
   * @returns {Promise<{profile: ?nsIToolkitProfile, skipped: string[]}>}
   * @throws {ZenImportError}
   */
  async import({
    path,
    name = "",
    isFresh = false,
    toNewProfile = false,
    onProgress = () => {},
    signal,
  }) {
    if (this.#running) {
      throw new ZenImportError("unknown");
    }
    this.#running = true;
    let profile = null;
    let importDir = null;
    try {
      const { wasSignedIn } = await this.check(path);
      let targetPath = PathUtils.profileDir;
      if (toNewProfile) {
        profile = this.#createProfile();
        targetPath = profile.rootDir.path;
      }
      importDir = PathUtils.join(targetPath, IMPORT_DIR);
      await this.#prepare(importDir);

      const staged = PathUtils.join(importDir, "staged");
      const { skipped } = await this.#copyUnchanged(path, staged, {
        onProgress,
        signal,
      });
      await this.#convert(path, staged, targetPath);
      throwIfAborted(signal);

      await IOUtils.writeJSON(PathUtils.join(importDir, INFO_FILE), {
        name,
        date: Date.now(),
        isFresh: isFresh || toNewProfile,
        wasSignedIn,
        skipped,
      });
      if (toNewProfile) {
        try {
          this.#profileService.flush();
        } catch (ex) {
          throw new ZenImportError("profile-list", { cause: ex });
        }
      } else {
        // Only now: until the new data is complete, the way back from an
        // earlier import stays open.
        await IOUtils.remove(PathUtils.join(importDir, "previous"), {
          recursive: true,
          ignoreAbsent: true,
        });
      }
      await this.#setMarker(importDir, "ready");
      onProgress({ phase: "ready", progress: 1 });
      return { profile, skipped };
    } catch (ex) {
      const error = await this.#toImportError(ex, importDir);
      await this.#cleanUp(importDir, profile);
      throw error;
    } finally {
      this.#running = false;
      Services.obs.notifyObservers(null, CHANGED_TOPIC);
    }
  }

  get #profileService() {
    return Cc["@mozilla.org/toolkit/profile-service;1"].getService(
      Ci.nsIToolkitProfileService
    );
  }

  #createProfile() {
    try {
      return this.#profileService.createUniqueProfile(
        null,
        "Zen",
        "zen-import"
      );
    } catch (ex) {
      throw new ZenImportError("profile-list", { cause: ex });
    }
  }

  async #prepare(importDir) {
    try {
      await IOUtils.makeDirectory(importDir, { permissions: 0o700 });
      const marker = await this.#getMarker(importDir);
      if (marker == "ready") {
        await IOUtils.remove(PathUtils.join(importDir, marker));
      }
      const staged = PathUtils.join(importDir, "staged");
      await IOUtils.remove(staged, { recursive: true, ignoreAbsent: true });
      await IOUtils.makeDirectory(staged, { permissions: 0o700 });
    } catch (ex) {
      throw new ZenImportError("not-writable", { cause: ex });
    }
  }

  async #cleanUp(importDir, profile) {
    try {
      if (profile) {
        profile.remove(true);
      } else if (importDir) {
        await IOUtils.remove(PathUtils.join(importDir, "staged"), {
          recursive: true,
          ignoreAbsent: true,
        });
      }
    } catch (ex) {
      console.error("Could not remove an unfinished import", ex);
    }
  }

  async #toImportError(ex, importDir) {
    if (ex instanceof ZenImportError) {
      return ex;
    }
    console.error(ex);
    try {
      if (importDir && getFile(importDir).diskSpaceAvailable < SPARE_BYTES) {
        return new ZenImportError("disk-full", { cause: ex });
      }
    } catch {}
    return new ZenImportError("unknown", { cause: ex });
  }

  /**
   * Makes a copy during which the profile was closed and nothing changed in
   * it. SQLite's logs (-wal) are copied with their databases, so a Zen that
   * crashed loses nothing either.
   */
  async #copyUnchanged(source, staged, { onProgress, signal }) {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      while (this.isInUse(source)) {
        onProgress({ phase: "waiting", progress: 0 });
        await sleep(IN_USE_POLL_MS, signal);
        throwIfAborted(signal);
      }
      onProgress({ phase: "copying", progress: 0 });
      let list;
      try {
        list = await this.#listFiles(source, signal);
        await this.#copy(list, source, staged, { onProgress, signal });
      } catch (ex) {
        // Files that come and go are what an open Zen looks like.
        if (ex.code == "cancelled" || !this.isInUse(source)) {
          throw ex;
        }
      }
      if (
        list &&
        !this.isInUse(source) &&
        (await this.#isUnchanged(list, source, signal))
      ) {
        return list;
      }
      throwIfAborted(signal);
      await IOUtils.remove(staged, { recursive: true, ignoreAbsent: true });
      await IOUtils.makeDirectory(staged, { permissions: 0o700 });
    }
    throw new ZenImportError("source-changed");
  }

  #isExcluded(name) {
    name = name.toLowerCase();
    return (
      EXCLUDED.has(name) ||
      EXCLUDED_PATTERNS.some(pattern => pattern.test(name))
    );
  }

  /**
   * Links are followed, so that the copy has files of its own: through a link
   * that was copied as one, this browser would write to Zen's file.
   *
   * @returns {Promise<{dirs: string[][], files: object[], size: number,
   *   skipped: string[]}>} `dirs` and each file's `parts` are relative to the
   *   profile. `skipped` has links that lead nowhere or round in circles.
   */
  async #listFiles(source, signal) {
    const list = { dirs: [], files: [], size: 0, skipped: [] };
    const visit = async (dir, parts, ancestors) => {
      throwIfAborted(signal);
      let children;
      try {
        children = await IOUtils.getChildren(dir);
      } catch (ex) {
        throw new ZenImportError("unreadable", {
          file: parts.join("/"),
          cause: ex,
        });
      }
      for (const path of children) {
        const childParts = [...parts, PathUtils.filename(path)];
        const relative = childParts.join("/");
        if (!parts.length && this.#isExcluded(childParts[0])) {
          continue;
        }
        let isLink = false;
        let info;
        try {
          isLink = getFile(path).isSymlink();
          info = await IOUtils.stat(path);
        } catch (ex) {
          if (isLink) {
            list.skipped.push(relative);
            continue;
          }
          throw new ZenImportError("unreadable", {
            file: relative,
            cause: ex,
          });
        }
        if (info.type == "directory") {
          const real = isLink ? resolvePath(path) : null;
          if (
            childParts.length > MAX_DEPTH ||
            (real && ancestors.some(ancestor => isInside(ancestor, real)))
          ) {
            list.skipped.push(relative);
            continue;
          }
          list.dirs.push(childParts);
          await visit(path, childParts, [...ancestors, real ?? path]);
        } else if (info.type == "regular") {
          list.files.push({
            parts: childParts,
            size: info.size,
            lastModified: info.lastModified,
          });
          list.size += info.size;
        }
        // Anything else is a socket or a pipe, with nothing in it.
      }
    };
    await visit(source, [], [resolvePath(source)]);
    return list;
  }

  async #copy(list, source, staged, { onProgress, signal }) {
    const available = getFile(staged).diskSpaceAvailable;
    if (available < list.size + SPARE_BYTES) {
      throw new ZenImportError("disk-full");
    }
    for (const parts of list.dirs) {
      await IOUtils.makeDirectory(PathUtils.join(staged, ...parts), {
        permissions: 0o700,
      });
    }
    let copied = 0;
    const copyFile = async ({ parts, size }) => {
      const from = PathUtils.join(source, ...parts);
      const to = PathUtils.join(staged, ...parts);
      try {
        await IOUtils.copy(from, to);
      } catch (ex) {
        if (getFile(staged).diskSpaceAvailable < size + SPARE_BYTES) {
          throw new ZenImportError("disk-full", { cause: ex });
        }
        throw new ZenImportError("unreadable", {
          file: parts.join("/"),
          cause: ex,
        });
      }
      // The copy has the original's permissions, and that may be a file from a
      // read-only place, such as a link to a user.js in the Nix store.
      const { permissions } = await IOUtils.stat(to);
      if ((permissions & 0o600) != 0o600) {
        await IOUtils.setPermissions(to, permissions | 0o600);
      }
      copied += size;
      onProgress({
        phase: "copying",
        progress: list.size ? copied / list.size : 1,
      });
    };
    for (let i = 0; i < list.files.length; i += COPIES_AT_ONCE) {
      throwIfAborted(signal);
      // Waits for all of them, so that none is still at it when the copy is
      // removed after a failure.
      const results = await Promise.allSettled(
        list.files.slice(i, i + COPIES_AT_ONCE).map(copyFile)
      );
      const failure = results.find(({ status }) => status == "rejected");
      if (failure) {
        throw failure.reason;
      }
    }
  }

  async #isUnchanged(before, source, signal) {
    let after;
    try {
      after = await this.#listFiles(source, signal);
    } catch (ex) {
      if (ex.code == "cancelled") {
        throw ex;
      }
      return false;
    }
    const toKey = ({ parts, size, lastModified }) =>
      `${parts.join("/")}\0${size}\0${lastModified}`;
    const keys = new Set(before.files.map(toKey));
    return (
      after.files.length == before.files.length &&
      after.files.every(file => keys.has(toKey(file)))
    );
  }

  /* What has to be different in the copy */

  async #convert(source, staged, target) {
    const sourcePaths = [source, resolvePath(source)];
    const prefsPath = PathUtils.join(staged, "prefs.js");
    await IOUtils.write(
      prefsPath,
      latin1.encode(
        this.convertPrefs(
          latin1.decode(await IOUtils.read(prefsPath)),
          sourcePaths,
          target
        )
      )
    );
    for (const name of FILES_WITH_PATHS) {
      const path = PathUtils.join(staged, name);
      if (await IOUtils.exists(path)) {
        const text = latin1.decode(await IOUtils.read(path));
        await IOUtils.write(
          path,
          latin1.encode(replaceProfilePath(text, sourcePaths, target))
        );
      }
    }
  }

  /**
   * @param {string} text A prefs.js, one character per byte
   * @param {string[]} sourcePaths The folder of the profile it is from
   * @param {string} target The folder it is for
   * @returns {string}
   */
  convertPrefs(text, sourcePaths, target) {
    const { version, appBuildID, platformVersion, platformBuildID } =
      Services.appinfo;
    const added = new Map([
      // Restore the tabs that were open, whatever the setting says.
      ["browser.sessionstore.resume_session_once", "true"],
      ["zen.welcome-screen.seen", "true"],
      // Not a new version to tell the user about.
      ["zen.updates.last-version", `"${version}"`],
      ["zen.updates.last-build-id", `"${appBuildID}"`],
      ["browser.startup.homepage_override.mstone", `"${platformVersion}"`],
      ["browser.startup.homepage_override.buildID", `"${platformBuildID}"`],
      // Makes the add-on manager look at the add-ons' files again.
      ["extensions.lastAppVersion", `"0"`],
    ]);
    const isDropped = name =>
      added.has(name) ||
      DROPPED_PREFS.has(name) ||
      (DROPPED_PREF_PREFIXES.some(prefix => name.startsWith(prefix)) &&
        !KEPT_PREF_PREFIXES.some(prefix => name.startsWith(prefix)));
    const lines = text.split("\n").filter(line => {
      const match = PREF_LINE.exec(line);
      return !match || !isDropped(match[1]);
    });
    while (lines.at(-1) === "") {
      lines.pop();
    }
    for (const [name, value] of added) {
      lines.push(`user_pref("${name}", ${value});`);
    }
    return replaceProfilePath(lines.join("\n") + "\n", sourcePaths, target);
  }

  /* After an import */

  async #getMarker(importDir) {
    for (const marker of MARKERS) {
      if (await IOUtils.exists(PathUtils.join(importDir, marker))) {
        return marker;
      }
    }
    return null;
  }

  async #setMarker(importDir, marker) {
    // The new one first: without any marker, the folder counts as leftovers.
    await IOUtils.writeUTF8(PathUtils.join(importDir, marker), "", {
      flush: true,
    });
    for (const other of MARKERS) {
      if (other != marker) {
        await IOUtils.remove(PathUtils.join(importDir, other));
      }
    }
  }

  get #importDir() {
    return PathUtils.join(PathUtils.profileDir, IMPORT_DIR);
  }

  /** Restarts the browser, which puts the new data in place. */
  restart() {
    Services.startup.quit(
      Ci.nsIAppStartup.eAttemptQuit | Ci.nsIAppStartup.eRestart
    );
  }

  /** Opens a new profile in a browser of its own, next to this one. */
  openProfile(profile) {
    Services.startup.createInstanceWithProfile(profile);
  }

  /**
   * @returns {Promise<{state: ?string, hasPrevious: boolean, name: string,
   *   date: number, isUndo: boolean}>} What the last import has led to
   */
  async getStatus() {
    const importDir = this.#importDir;
    const state = await this.#getMarker(importDir);
    let info = {};
    try {
      info = await IOUtils.readJSON(PathUtils.join(importDir, INFO_FILE));
    } catch {}
    return {
      ...info,
      state,
      hasPrevious:
        state == "done" &&
        (await IOUtils.exists(PathUtils.join(importDir, "previous"))),
    };
  }

  /** Lets the next startup change back to the data from before the import. */
  async undo() {
    const importDir = this.#importDir;
    const status = await this.getStatus();
    if (!status.hasPrevious || this.#running) {
      throw new ZenImportError("unknown");
    }
    const staged = PathUtils.join(importDir, "staged");
    await IOUtils.remove(staged, { recursive: true, ignoreAbsent: true });
    await IOUtils.move(PathUtils.join(importDir, "previous"), staged);
    await IOUtils.writeJSON(PathUtils.join(importDir, INFO_FILE), {
      name: status.name,
      date: Date.now(),
      isUndo: !status.isUndo,
    });
    await this.#setMarker(importDir, "ready");
    Services.obs.notifyObservers(null, CHANGED_TOPIC);
  }

  /** Deletes the data that an import has replaced. */
  async deletePrevious() {
    if (!(await this.getStatus()).hasPrevious || this.#running) {
      return;
    }
    await IOUtils.remove(this.#importDir, { recursive: true });
    Services.obs.notifyObservers(null, CHANGED_TOPIC);
  }

  /** Runs once the first window is there, which means that the data works. */
  async onFirstWindow() {
    const importDir = this.#importDir;
    if (this.#running || !(await IOUtils.exists(importDir))) {
      return;
    }
    const marker = await this.#getMarker(importDir);
    if (marker == "applied" || marker == "applied-again") {
      await this.#setMarker(importDir, "done");
      const status = await this.getStatus();
      this.#announce(
        status.isUndo ? "zen-import-toast-undone" : "zen-import-toast-done",
        status.wasSignedIn && !status.isUndo ? "zen-import-toast-sign-in" : null
      );
      if (status.isFresh) {
        await IOUtils.remove(importDir, { recursive: true });
      }
    } else if (marker == "failed" || marker == "reverted") {
      this.#announce("zen-import-toast-failed", "zen-import-toast-kept");
      await IOUtils.remove(importDir, { recursive: true });
    } else {
      await this.#removeLeftovers(importDir, marker);
    }
    if (marker) {
      Services.obs.notifyObservers(null, CHANGED_TOPIC);
    }
  }

  /** Tidies up when the browser was closed in the middle of something. */
  async #removeLeftovers(importDir, marker) {
    const staged = PathUtils.join(importDir, "staged");
    const previous = PathUtils.join(importDir, "previous");
    const hasPrevious = await IOUtils.exists(previous);
    if (marker == "done" && !hasPrevious && (await IOUtils.exists(staged))) {
      // While preparing to go back to it.
      await IOUtils.move(staged, previous);
    } else if (!marker || marker == "done") {
      await IOUtils.remove(hasPrevious ? staged : importDir, {
        recursive: true,
        ignoreAbsent: true,
      });
    }
  }

  #announce(messageId, descriptionId) {
    const win = lazy.BrowserWindowTracker.getTopWindow({
      private: false,
      allowPopups: false,
    });
    win?.MozXULElement.insertFTLIfNeeded("browser/zen-import.ftl");
    win?.gZenUIManager
      ?.showToast(messageId, { timeout: 8000, descriptionId })
      ?.catch?.(console.error);
  }
}

export const ZenProfileImport = new nsZenProfileImport();
