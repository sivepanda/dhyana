// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

// Dhanya: `npm run engines:bump`. Points engines.json at the newest CEF
// build for the current Chrome stable on Linux, downloads the archives to
// compute their SHA-256 (the CEF index only publishes SHA-1, which is
// checked), and rewrites engines.json. Nothing else needs editing for a CEF
// bump; `npm run download:engines` then unpacks it and the next build
// reconfigures.
//
//   npm run engines:bump                      # newest CEF for Chrome stable
//   npm run engines:bump -- --dry-run         # only show what it would pick
//   npm run engines:bump -- --cef 158.0.7+g8900448+chromium-158.0.8127.108
//   node scripts/bump-engines.mjs --json      # only print what it would pick, for
//                                             # scripts (dhanya-update.py)

import fs from 'node:fs/promises';
import path from 'node:path';

import {
  CACHE,
  CEF_PLATFORMS,
  ENGINES_JSON,
  ROOT,
  cefUrl,
  download,
  fetchJson,
  logger,
  readPins,
} from './engines-lib.mjs';

const { log, fail } = logger('engines:bump');
const CEF_INDEX = 'https://cef-builds.spotifycdn.com/index.json';
const CHROMIUM_SRC = 'https://chromium.googlesource.com/chromium/src/+/refs/tags';
const CHROME_STABLE =
  'https://versionhistory.googleapis.com/v1/chrome/platforms/linux/channels/stable/versions?pageSize=1';

function parseArgs(argv) {
  const args = { dryRun: false, cef: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dry-run') args.dryRun = true;
    else if (argv[i] === '--json') args.json = true;
    else if (argv[i] === '--cef') args.cef = argv[++i];
    else fail(`unknown argument ${argv[i]}`);
  }
  return args;
}

const nums = (v) => v.split('+')[0].split('.').map(Number);
function cmp(a, b) {
  const x = nums(a);
  const y = nums(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  }
  return 0;
}

// Newest stable CEF build, preferring one built on exactly Chrome stable, then
// one on the same Chromium milestone, then the newest CEF has at all (CEF
// usually lags a new Chrome milestone by a few days to weeks).
function pickCef(versions, chrome) {
  const stable = versions
    .filter((v) => v.channel === 'stable' && v.files.some((f) => f.type === 'minimal'))
    .sort((a, b) => cmp(b.chromium_version, a.chromium_version) || cmp(b.cef_version, a.cef_version));
  if (!stable.length) fail('the CEF index lists no stable minimal builds for linux64');
  const exact = stable.find((v) => v.chromium_version === chrome);
  if (exact) return { pick: exact, match: 'exact' };
  const major = chrome.split('.')[0];
  const sameMilestone = stable.find((v) => v.chromium_version.split('.')[0] === major);
  if (sameMilestone) return { pick: sameMilestone, match: 'milestone' };
  return { pick: stable[0], match: 'behind' };
}

// The spelling dictionaries we ship must have the names the new Chromium looks
// for, or it downloads them from Google.
async function checkDictionaries(chromium) {
  const dir = path.join(ROOT, 'src/zen/engines/backends/cef/dictionaries');
  const url = `${CHROMIUM_SRC}/${chromium}/components/spellcheck/common/spellcheck_common.cc?format=TEXT`;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const source = Buffer.from(await res.text(), 'base64').toString();
    for (const file of await fs.readdir(dir)) {
      const [, language, version] = file.match(/^(.+?)(-\d+-\d+)\.bdic$/) ?? [];
      if (!language) continue;
      const wanted = source.match(new RegExp(`\\{"${language}",\\s*"(-\\d+-\\d+)"\\}`))?.[1] ?? '-3-0';
      if (wanted !== version) {
        log(`warning: Chromium now wants ${language}${wanted}.bdic, not ${file}; see UPDATING.md`);
      }
    }
  } catch (e) {
    log(`warning: could not check the spelling dictionaries (${e.message}); see UPDATING.md`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const pins = await readPins();
  log('reading Chrome stable and the CEF build index');
  const [chromeRes, index] = await Promise.all([fetchJson(CHROME_STABLE), fetchJson(CEF_INDEX)]);
  const chrome = chromeRes.versions?.[0]?.version;
  if (!chrome) fail('could not read the Chrome stable version');

  let choice;
  if (args.cef) {
    const v = index.linux64.versions.find((x) => x.cef_version === args.cef);
    if (!v) fail(`CEF ${args.cef} is not in the index`);
    choice = { pick: v, match: 'requested' };
  } else {
    choice = pickCef(index.linux64.versions, chrome);
  }
  const { pick, match } = choice;
  if (args.json) {
    // Last line of the output. `newer` is false for the pinned or an older CEF.
    console.log(
      JSON.stringify({
        pinned: pins.cef.version,
        pick: pick.cef_version,
        newer: cmp(pick.cef_version, pins.cef.version) > 0,
        match,
        chrome,
      })
    );
    return;
  }
  log(`Chrome stable (Linux): ${chrome}`);
  log(`CEF pick: ${pick.cef_version} (Chromium ${pick.chromium_version})`);
  if (match === 'milestone') log('note: no CEF build on that exact Chrome yet; same milestone used');
  if (match === 'behind') {
    log(`warning: CEF has no build for Chromium ${chrome.split('.')[0]} yet; this is the newest CEF there is`);
  }

  const old = pins.cef;
  if (old.version === pick.cef_version) {
    log(`engines.json already pins ${old.version}; nothing to do`);
    return;
  }
  if (cmp(pick.cef_version, old.version) < 0 && match !== 'requested') {
    fail(`refusing to go back from ${old.version} to ${pick.cef_version}; pass --cef to force`);
  }

  const platforms = {};
  for (const platform of CEF_PLATFORMS) {
    const entry = index[platform]?.versions.find((x) => x.cef_version === pick.cef_version);
    const file = entry?.files.find((f) => f.type === 'minimal');
    if (!file) {
      log(`warning: no ${platform} minimal build for ${pick.cef_version}; dropping that platform`);
      continue;
    }
    platforms[platform] = { file: file.name, size: file.size, sha1: file.sha1 };
  }
  if (!platforms.linux64) fail('no linux64 build for the picked version');

  await checkDictionaries(pick.chromium_version);

  if (args.dryRun) {
    for (const [p, f] of Object.entries(platforms)) log(`would pin ${p}: ${f.file}`);
    return;
  }

  const next = { ...old, version: pick.cef_version, chromium: pick.chromium_version, platforms: {} };
  for (const [platform, f] of Object.entries(platforms)) {
    const sha256 = await download(cefUrl(pins, f.file), path.join(CACHE, f.file), f, { log, fail });
    next.platforms[platform] = { file: f.file, size: f.size, sha256 };
  }
  pins.cef = next;
  await fs.writeFile(ENGINES_JSON, JSON.stringify(pins, null, 2) + '\n');

  // Drop the previous version's archives from the cache.
  for (const p of Object.values(old.platforms)) {
    if (!Object.values(next.platforms).some((n) => n.file === p.file)) {
      await fs.rm(path.join(CACHE, p.file), { force: true });
    }
  }

  console.log('');
  console.log(`CEF ${old.version} -> ${next.version}`);
  console.log(`Chromium ${old.chromium} -> ${next.chromium} (Chrome stable is ${chrome})`);
  for (const platform of new Set([...Object.keys(old.platforms), ...Object.keys(next.platforms)])) {
    const o = old.platforms[platform];
    const n = next.platforms[platform];
    console.log(`  ${platform}: ${o ? o.sha256.slice(0, 16) : '(none)'}… -> ${n ? n.sha256.slice(0, 16) : '(dropped)'}…`);
  }
  console.log('');
  console.log('Next: npm run download:engines, build, run the CEF gtest, commit engines.json.');
}

await main();
