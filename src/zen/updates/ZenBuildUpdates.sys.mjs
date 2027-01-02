/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { AppConstants } from "resource://gre/modules/AppConstants.sys.mjs";

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  BrowserWindowTracker: "resource:///modules/BrowserWindowTracker.sys.mjs",
  clearInterval: "resource://gre/modules/Timer.sys.mjs",
  nsZenPeriodicTask: "resource:///modules/ZenPeriodicTask.sys.mjs",
  setInterval: "resource://gre/modules/Timer.sys.mjs",
  Subprocess: "resource://gre/modules/Subprocess.sys.mjs",
});

const kLocationPref = "zen.updates.builds.location";
// The build the user already said "Later" to.
const kDismissedPref = "zen.updates.builds.dismissed";
// Set while the browser is closed for a swap, so that the next start knows to
// look at how it went.
const kPendingPref = "zen.updates.builds.pending";
const kResumeSessionPref = "browser.sessionstore.resume_session_once";

const kFirstCheckDelayMs = 30 * 1000;
const kCheckIntervalMs = 6 * 60 * 60 * 1000;
const kProgressIntervalMs = 500;
const kStopTimeoutMs = 3000;

// One text for errors that need the same answer. Others have their own.
const kErrorTexts = {
  "bad-manifest": "damaged",
  "bad-size": "damaged",
  "bad-hash": "damaged",
  "bad-package": "damaged",
  download: "unreachable",
  "bad-program": "unwritable",
  "mount-point": "unwritable",
  root: "unwritable",
  "no-profile": "bad-profile",
};
const kErrorsWithText = new Set([
  "backup",
  "bad-location",
  "bad-profile",
  "busy",
  "damaged",
  "development-build",
  "interrupted",
  "locked",
  "missing-tool",
  "no-manifest",
  "no-saved-profile",
  "no-space",
  "restore",
  "system-package",
  "unreachable",
  "unwritable",
  "wont-start",
  "wrong-platform",
]);

class UpdateError extends Error {
  constructor(code, message = code) {
    super(message);
    this.code = code;
  }
}

/**
 * Looks for newer builds of Dhyana where the user keeps them, installs one
 * and goes back to an earlier one. The work is done by the script
 * "dhyana-update" beside the program, which also runs without the browser;
 * this drives it and holds the state that the notice and the settings show.
 */
class nsZenBuildUpdates {
  CHANGED_TOPIC = "zen-build-updates-changed";
  NOTICE_TOPIC = "zen-build-updates-notice";

  /**
   * @type {"idle"|"checking"|"newest"|"available"|"preparing"|"restarting"}
   */
  phase = "idle";

  /** What the last failure was: a code of the script, or null. */
  error = null;

  /** What failed: "check", "install" or "rollback". */
  errorDuring = null;

  /** The newer build: { id, date, commit, size, notes, skipped }, or null. */
  build = null;

  /** Percent of the package that is here, or null when that isn't known. */
  progress = null;

  #task = null;
  #preparation = null;
  #noticeShownFor = null;
  #checkedLocation = null;

  get location() {
    return Services.prefs.getStringPref(kLocationPref, "").trim();
  }

  set location(value) {
    Services.prefs.setStringPref(kLocationPref, value.trim());
  }

  get isAvailable() {
    return AppConstants.platform == "linux";
  }

  get isBusy() {
    return ["checking", "preparing", "restarting"].includes(this.phase);
  }

  get helperPath() {
    const program = Services.dirsvc.get("XREExeF", Ci.nsIFile).parent;
    return PathUtils.join(program.path, "dhyana-update");
  }

  /** @returns {string|null} The Fluent id that says what went wrong. */
  get errorL10nId() {
    return this.error && this.errorTextId(this.error);
  }

  /**
   * @param {string} id A build ID, such as "20261231031755": the time on the
   *   computer that built it, whatever its time zone.
   * @returns {string} That time for the user. Two builds of one day differ.
   */
  formatBuildDate(id) {
    const [, year, month, day, hour, minute] = id
      .match(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)/)
      .map(Number);
    return this.formatDate(new Date(year, month - 1, day, hour, minute));
  }

  formatDate(date) {
    return new Intl.DateTimeFormat(Services.locale.appLocaleAsBCP47, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(date);
  }

  errorTextId(code) {
    const text = kErrorTexts[code] ?? code;
    return `zen-build-update-error-${kErrorsWithText.has(text) ? text : "other"}`;
  }

  /**
   * Begins to look for builds now and then. Without a location nothing calls
   * this, and a check without one doesn't start anything either.
   */
  start() {
    if (this.#task || !this.isAvailable) {
      return;
    }
    this.#task = new lazy.nsZenPeriodicTask(
      () => this.check({ quiet: true }),
      kCheckIntervalMs
    );
    this.#task.start(kFirstCheckDelayMs);
    this.#reportLastSwap().catch(console.error);
  }

  stop() {
    this.#task?.stop();
    this.#task = null;
  }

  /** For a new location: what is known came from the old one. */
  locationChanged() {
    if (this.location != this.#checkedLocation) {
      this.forget();
    }
  }

  forget() {
    if (this.phase == "preparing" || this.phase == "restarting") {
      return;
    }
    this.#checkedLocation = null;
    this.#set({ phase: "idle", build: null, error: null });
  }

  #set(changes) {
    Object.assign(this, { progress: null }, changes);
    Services.obs.notifyObservers(null, this.CHANGED_TOPIC);
  }

  #fail(during, ex, phase) {
    const code = ex instanceof UpdateError ? ex.code : "other";
    if (code == "other" || during != "check") {
      console.error(`Dhyana update, ${during}:`, ex.message);
    }
    this.#set({ phase, error: code, errorDuring: during });
  }

  /**
   * Runs the script.
   *
   * @param {string[]} args
   * @param {(key: string, value: string) => void} onValue Called for each
   *   line it prints.
   * @param {(process: object) => void} onStart
   */
  async #run(args, onValue = () => {}, onStart = () => {}) {
    let process;
    try {
      process = await lazy.Subprocess.call({
        command: "/bin/sh",
        arguments: [this.helperPath, "--porcelain", ...args],
      });
    } catch (ex) {
      throw new UpdateError("missing-tool", ex.message);
    }
    onStart(process);
    let error = null;
    let message = "";
    let rest = "";
    let chunk;
    while ((chunk = await process.stdout.readString())) {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop();
      for (const line of lines) {
        const at = line.indexOf("=");
        const [key, value] = [line.slice(0, at), line.slice(at + 1)];
        if (key == "error") {
          error = value;
        } else if (key == "message") {
          message = value;
        } else if (at > 0) {
          onValue(key, value);
        }
      }
    }
    const { exitCode } = await process.wait();
    if (error || exitCode != 0) {
      throw new UpdateError(error ?? "other", message || `exit ${exitCode}`);
    }
  }

  /**
   * Looks for a newer build.
   *
   * @param {object} [options]
   * @param {boolean} [options.quiet] Nobody asked: a new build gets a notice,
   *   and not reaching the place is nothing to report.
   */
  async check({ quiet = false } = {}) {
    if (this.isBusy || !this.location || !this.isAvailable) {
      return;
    }
    const { location } = this;
    this.#checkedLocation = location;
    this.#set({ phase: "checking", error: null });
    const values = {};
    const notes = [];
    try {
      await this.#run(["check", "--from", location], (key, value) => {
        if (key == "note") {
          notes.push(value);
        } else {
          values[key] = value;
        }
      });
    } catch (ex) {
      this.#fail("check", ex, this.build ? "available" : "idle");
      return;
    }
    if (location != this.location) {
      this.#set({ phase: "idle", build: null });
      return;
    }
    if (values.newer != "1") {
      this.#set({ phase: "newest", build: null });
      return;
    }
    const build = {
      id: values.build,
      date: values.date,
      commit: values.commit,
      size: Number(values.size),
      skipped: values.skipped == "1",
      notes,
    };
    this.#set({ phase: "available", build });
    if (
      quiet &&
      !build.skipped &&
      build.id != Services.prefs.getStringPref(kDismissedPref, "") &&
      build.id != this.#noticeShownFor &&
      this.#showNotice()
    ) {
      this.#noticeShownFor = build.id;
    }
  }

  /** @returns {boolean} Whether a window showed what the state is. */
  #showNotice() {
    const window = lazy.BrowserWindowTracker.getTopWindow({
      allowPopups: false,
    });
    const request = { window, shown: false };
    if (window) {
      Services.obs.notifyObservers(
        { wrappedJSObject: request },
        this.NOTICE_TOPIC
      );
    }
    return request.shown;
  }

  /** "Later": this build isn't announced again. The settings still offer it. */
  dismiss() {
    if (this.build) {
      Services.prefs.setStringPref(kDismissedPref, this.build.id);
    }
  }

  /**
   * Gets the newer build while the browser runs, then closes the browser. The
   * script swaps the versions and starts it again.
   */
  async install() {
    if (this.isBusy || !this.build) {
      return;
    }
    // Another one can begin while this one, called off, is still ending.
    const preparation = { process: null };
    const isCurrent = () => this.#preparation == preparation;
    this.#preparation = preparation;
    this.#set({ phase: "preparing", error: null });
    const values = {};
    const timer = lazy.setInterval(async () => {
      if (values.step != "download" || !values.file) {
        return;
      }
      const stat = await IOUtils.stat(values.file).catch(() => null);
      if (stat && isCurrent() && values.step == "download") {
        const progress = Math.floor((100 * stat.size) / Number(values.total));
        this.#set({ progress: Math.min(progress, 100) });
      }
    }, kProgressIntervalMs);
    try {
      await this.#run(
        ["prepare", "--from", this.location, "--profile", PathUtils.profileDir],
        (key, value) => {
          values[key] = value;
          if (key == "step" && isCurrent()) {
            this.#set({});
          }
        },
        process => {
          preparation.process = process;
          if (!isCurrent()) {
            process.kill(kStopTimeoutMs);
          }
        }
      );
    } catch (ex) {
      if (isCurrent()) {
        this.#preparation = null;
        this.#fail("install", ex, "available");
      }
      return;
    } finally {
      lazy.clearInterval(timer);
    }
    if (isCurrent()) {
      this.#preparation = null;
      await this.#swap("install", ["apply", "--build", values.ready]);
    }
  }

  /** Stops getting a build. What is complete stays for the next time. */
  cancel() {
    if (this.phase != "preparing") {
      return;
    }
    const preparation = this.#preparation;
    this.#preparation = null;
    this.#set({ phase: "available", error: null });
    // Without a process yet, it ends as soon as it has one.
    preparation?.process?.kill(kStopTimeoutMs);
  }

  /**
   * The versions to go back to, newest first, and why there can't be any.
   *
   * @returns {Promise<{reason: string|null, versions: object[]}>}
   */
  async status() {
    const result = { reason: null, versions: [], last: {} };
    if (!this.isAvailable) {
      return result;
    }
    try {
      await this.#run(["status"], (key, value) => {
        if (key == "reason") {
          result.reason = value;
        } else if (key == "previous") {
          const [name, build, version, until, profile] = value.split("\t");
          result.versions.push({
            name,
            build,
            version,
            until: new Date(Number(until) * 1000),
            // Only the profile that was in use then was saved.
            hasProfile: profile == PathUtils.profileDir,
          });
        } else if (key.startsWith("last-")) {
          result.last[key.slice(5)] = value;
        }
      });
    } catch (ex) {
      result.reason = ex.code ?? "other";
    }
    return result;
  }

  /**
   * @param {string} name A version from status().
   * @param {boolean} restoreProfile Whether to bring back the profile that was
   *   saved with it, or go on with the current one.
   */
  async rollback(name, restoreProfile) {
    if (this.isBusy) {
      return;
    }
    await this.#swap("rollback", [
      "rollback",
      "--version",
      name,
      restoreProfile ? "--restore-profile" : "--keep-profile",
    ]);
  }

  /**
   * Leaves the swap to the script and closes the browser.
   *
   * @param {string} during What to call it if it fails.
   * @param {string[]} args The command for the script.
   */
  async #swap(during, args) {
    const phase = this.build ? "available" : "idle";
    this.#set({ phase: "restarting", error: null });
    if (!this.askToQuit()) {
      this.#set({ phase });
      return;
    }
    try {
      await this.#run([
        ...args,
        "--pid",
        String(Services.appinfo.processID),
        "--profile",
        PathUtils.profileDir,
        "--local-profile",
        PathUtils.localProfileDir,
      ]);
    } catch (ex) {
      this.#fail(during, ex, phase);
      return;
    }
    Services.prefs.setStringPref(kPendingPref, during);
    Services.prefs.setBoolPref(kResumeSessionPref, true);
    Services.prefs.savePrefFile(null);
    if (!this.quit()) {
      Services.prefs.clearUserPref(kPendingPref);
      Services.prefs.clearUserPref(kResumeSessionPref);
      await this.#run(["cancel"]).catch(console.error);
      this.#set({ phase });
    }
  }

  /** @returns {boolean} Whether nothing (such as a download) objects. */
  askToQuit() {
    const cancelQuit = Cc["@mozilla.org/supports-PRBool;1"].createInstance(
      Ci.nsISupportsPRBool
    );
    Services.obs.notifyObservers(
      cancelQuit,
      "quit-application-requested",
      "restart"
    );
    return !cancelQuit.data;
  }

  /**
   * @returns {boolean} Whether the browser is closing now, which can take a
   *   while. False if a page asked to stay.
   */
  quit() {
    Services.startup.quit(Ci.nsIAppStartup.eAttemptQuit);
    return Services.startup.attemptingQuit;
  }

  /** After a swap that didn't go through, says so once. */
  async #reportLastSwap() {
    const during = Services.prefs.getStringPref(kPendingPref, "");
    if (!during) {
      return;
    }
    Services.prefs.clearUserPref(kPendingPref);
    const { last } = await this.status();
    if (last.result != "failed" && last.result != "interrupted") {
      return;
    }
    if (during == "install" && last["to-build"]) {
      Services.prefs.setStringPref(kDismissedPref, last["to-build"]);
    }
    this.#fail(during, new UpdateError(last.code), this.phase);
    this.#showNotice();
  }
}

export const ZenBuildUpdates = new nsZenBuildUpdates();
