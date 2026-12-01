#!/usr/bin/env tsx
/**
 * Download the pinned tla2tools.jar into `.cache/formal/` and verify its
 * sha256. `npm run verify:formal` does this on demand; run it directly to warm
 * the cache (for example while building an image or before going offline).
 *
 * Usage: npm run formal:fetch
 */

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ensureTla2Tools } from '../../server/formal/tla2tools.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

try {
  const jar = await ensureTla2Tools({ repoRoot, log: (l) => console.log(l) });
  console.log(jar);
} catch (err) {
  console.error((err as Error).message);
  process.exit(2);
}
