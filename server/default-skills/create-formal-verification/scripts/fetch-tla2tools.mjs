#!/usr/bin/env node
// Download the pinned tla2tools.jar (TLC), check its sha256, cache it in the
// gitignored <root>/.cache/formal/ (or FORMAL_CACHE_DIR), and print its path.
//
//   node fetch-tla2tools.mjs [--root <dir>]
//
// Exit 0 with the jar path on stdout; 2 on a download or checksum failure.
// FORMAL_TLA2TOOLS_URL points at a mirror; the sha256 stays pinned.

import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

import { SetupError, ensureTla2Tools } from './formal-lib.mjs';

const argv = process.argv.slice(2);
const i = argv.indexOf('--root');
if (argv.length > 0 && (i !== 0 || !argv[1] || argv.length > 2)) {
  console.error('Usage: fetch-tla2tools.mjs [--root <dir>]');
  process.exit(2);
}
const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
const root = resolve(i === 0 ? argv[1] : top.status === 0 ? top.stdout.trim() : process.cwd());

try {
  console.log(await ensureTla2Tools({ root, log: (l) => console.error(l) }));
} catch (err) {
  console.error(
    err instanceof SetupError ? err.message : `Could not get tla2tools.jar: ${err.message}`,
  );
  process.exit(2);
}
