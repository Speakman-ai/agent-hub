#!/usr/bin/env tsx
/**
 * Model-check every TLA+ model under `formal/` with the pinned TLC.
 * See server/formal/verify-formal.ts for the layout, flags, and exit codes.
 *
 * Usage:
 *   npm run verify:formal
 *   npm run verify:formal -- --model _smoke
 *   npm run verify:formal -- --list
 */

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { verifyFormal } from '../../server/formal/verify-formal.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

process.exit(await verifyFormal({ repoRoot, argv: process.argv.slice(2) }));
