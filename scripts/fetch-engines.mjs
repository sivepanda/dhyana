// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

// Dhanya: fetches the prebuilt engine distributions pinned in engines.json
// into engine-deps/ (gitignored). Runs after `npm run download` (postdownload
// script). Safe to rerun: a platform whose stamp matches the pin is skipped,
// and an archive is only unpacked after its size and SHA-256 match.
//
//   node scripts/fetch-engines.mjs              # the host (or SURFER_COMPAT) platform
//   node scripts/fetch-engines.mjs --platform linuxarm64
//   node scripts/fetch-engines.mjs --check      # fail unless the pinned CEF is unpacked
//
// Environment:
//   DHANYA_SKIP_ENGINES=1   do nothing (for builds without --enable-zen-engine-blink)
//   SURFER_COMPAT           x86_64 / aarch64, picks the target platform like surfer does

import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { CACHE, DEPS, ROOT, STAMP, cefUrl, download, logger, readPins } from './engines-lib.mjs';

const { log, fail } = logger('fetch-engines');

function parseArgs(argv) {
  const args = { platform: null, check: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--platform') args.platform = argv[++i];
    else if (argv[i] === '--check') args.check = true;
    else fail(`unknown argument ${argv[i]}`);
  }
  return args;
}

// CEF platform names. Returns null where Dhanya ships no Blink engine, so
// `npm run download` keeps working on macOS and Windows.
function hostCefPlatform() {
  if (process.platform !== 'linux') return null;
  const compat = process.env.SURFER_COMPAT;
  const arch = compat === 'aarch64' ? 'arm64' : compat === 'x86_64' ? 'x64' : process.arch;
  return { x64: 'linux64', arm64: 'linuxarm64' }[arch] ?? null;
}

// Unpacks into a temporary sibling, then swaps it in, so an interrupted run
// never leaves a half-extracted tree behind the stamp.
async function unpack(archive, destDir, stamp) {
  const tmp = `${destDir}.tmp-${process.pid}`;
  await fs.rm(tmp, { recursive: true, force: true });
  await fs.mkdir(tmp, { recursive: true });
  log(`unpacking into ${path.relative(ROOT, destDir)}`);
  const r = spawnSync('tar', ['-xf', archive, '-C', tmp, '--strip-components=1', '--no-same-owner'], {
    stdio: 'inherit',
  });
  if (r.status !== 0) {
    await fs.rm(tmp, { recursive: true, force: true });
    fail(`tar failed with status ${r.status}`);
  }
  await fs.writeFile(path.join(tmp, STAMP), JSON.stringify(stamp, null, 2) + '\n');
  await fs.rm(destDir, { recursive: true, force: true });
  await fs.rename(tmp, destDir);
}

// configure reads the wrapper's source list from the CEF distribution. It
// only reruns when one of its declared inputs changes, and objdir/.mozconfig.json
// is one of them, so touching it makes the next `mach build` reconfigure
// against the new CEF.
async function invalidateConfigure() {
  const engine = path.join(ROOT, 'engine');
  if (!existsSync(engine)) return;
  for (const entry of await fs.readdir(engine)) {
    const f = path.join(engine, entry, '.mozconfig.json');
    if (entry.startsWith('obj-') && existsSync(f)) {
      const now = new Date();
      await fs.utimes(f, now, now);
      log(`${path.relative(ROOT, f)} touched: the next build reconfigures`);
    }
  }
}

async function fetchCef(pins, platform, checkOnly) {
  const pin = pins.cef.platforms[platform];
  if (!pin) fail(`engines.json has no CEF pin for ${platform}`);
  const destDir = path.join(DEPS, 'cef', platform);
  const stamp = { engine: 'cef', version: pins.cef.version, file: pin.file, sha256: pin.sha256 };

  let current = null;
  try {
    current = JSON.parse(await fs.readFile(path.join(destDir, STAMP), 'utf8'));
  } catch {}
  if (current && current.sha256 === stamp.sha256 && current.version === stamp.version) {
    log(`CEF ${pins.cef.version} (${platform}) already unpacked`);
    return;
  }
  if (checkOnly) fail(`CEF ${pins.cef.version} (${platform}) is not unpacked; run npm run download:engines`);
  const archive = path.join(CACHE, pin.file);
  await download(cefUrl(pins, pin.file), archive, pin, { log, fail });
  await unpack(archive, destDir, stamp);
  await invalidateConfigure();
  log(`CEF ${pins.cef.version} (${platform}) ready`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (process.env.DHANYA_SKIP_ENGINES) {
    log('DHANYA_SKIP_ENGINES is set, skipping');
    return;
  }
  const pins = await readPins();
  const platform = args.platform ?? hostCefPlatform();
  if (!platform) {
    log(`no Blink engine for ${process.platform}/${process.arch}, skipping`);
    return;
  }
  await fetchCef(pins, platform, args.check);
}

await main();
