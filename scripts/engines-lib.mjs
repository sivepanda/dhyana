// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

// Shared helpers for fetch-engines.mjs and bump-engines.mjs (Dhyana).

import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ENGINES_JSON = path.join(ROOT, 'engines.json');
export const DEPS = path.join(ROOT, 'engine-deps');
export const CACHE = path.join(DEPS, '.cache');
export const STAMP = '.dhyana-engine.json';
// Where scripts/build-patched-cef.sh puts its archives.
export const ARCHIVES =
  process.env.DHYANA_ENGINE_ARCHIVES || path.join(os.homedir(), '.local/share/dhyana/engine-archives');
export const CEF_PLATFORMS = ['linux64', 'linuxarm64'];

export function logger(name) {
  return {
    log: (msg) => console.log(`[${name}] ${msg}`),
    fail: (msg) => {
      console.error(`[${name}] error: ${msg}`);
      process.exit(1);
    },
  };
}

export async function readPins() {
  return JSON.parse(await fs.readFile(ENGINES_JSON, 'utf8'));
}

export function cefUrl(pins, file) {
  return pins.cef.baseUrl + encodeURIComponent(file);
}

async function hashFile(file, algo) {
  const hash = createHash(algo);
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

// Checks `file` against whichever of size / sha256 / sha1 `want` has.
// Returns { ok, sha256 }.
export async function verifyFile(file, want) {
  if (!existsSync(file)) return { ok: false };
  const { size } = await fs.stat(file);
  if (want.size !== undefined && size !== want.size) return { ok: false, why: `size ${size} != ${want.size}` };
  const sha256 = await hashFile(file, 'sha256');
  if (want.sha256 && sha256 !== want.sha256) return { ok: false, why: `sha256 ${sha256} != ${want.sha256}` };
  if (want.sha1) {
    const sha1 = await hashFile(file, 'sha1');
    if (sha1 !== want.sha1) return { ok: false, why: `sha1 ${sha1} != ${want.sha1}` };
  }
  return { ok: true, sha256 };
}

// Downloads `url` to `dest` (via dest.part) unless a verified copy is there.
// Returns the file's SHA-256. Calls `fail` if the result doesn't verify.
export async function download(url, dest, want, { log, fail }) {
  const cached = await verifyFile(dest, want);
  if (cached.ok) {
    log(`cached ${path.basename(dest)}`);
    return cached.sha256;
  }
  await fs.mkdir(path.dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  const mib = want.size ? ` (${(want.size / 1048576).toFixed(0)} MiB)` : '';
  log(`downloading ${url}${mib}`);
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await pipeline(Readable.fromWeb(res.body), createWriteStream(part));
      break;
    } catch (e) {
      if (attempt >= 3) fail(`download failed: ${e.message}`);
      log(`retrying after ${e.message}`);
    }
  }
  const got = await verifyFile(part, want);
  if (!got.ok) {
    await fs.rm(part, { force: true });
    fail(`${path.basename(dest)}: ${got.why}`);
  }
  await fs.rename(part, dest);
  return got.sha256;
}

export async function fetchJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}
