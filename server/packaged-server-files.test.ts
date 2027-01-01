import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ownLocationPaths } from './test/repo-path-reads.js';

/**
 * The server runs from source in the desktop app, which ships only the files it
 * lists. A file the server reads from elsewhere in the repo works in a checkout and
 * is silently missing there. These tests find such paths in the server source and
 * check that the app carries them. release-images.test.ts does it for Docker images.
 */

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(SERVER_DIR);

const SKIP_DIRS = new Set(['node_modules', 'test', 'default-skills', 'templates', 'uploads']);

// Run by a developer to write the spec, never by the server.
const GENERATOR = path.join(SERVER_DIR, 'openapi', 'generate.ts');

function serverSources(dir = SERVER_DIR): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return SKIP_DIRS.has(entry.name) ? [] : serverSources(full);
    return /\.(ts|mjs)$/.test(entry.name) && !/\.test\.|\.d\.ts$/.test(entry.name) ? [full] : [];
  });
}

/**
 * Repo paths outside server/ and shared/ that `source` builds from its own location.
 * The repo root itself is left out, since it is only used as a working directory.
 */
function outsidePaths(source: string, file: string): string[] {
  return [...new Set(ownLocationPaths(source, file))]
    .map((found) => path.relative(ROOT, found).split(path.sep).join('/'))
    .filter((rel) => rel && !rel.startsWith('..') && !/^(server|shared)(\/|$)/.test(rel));
}

/** Outside path to the server files that use it. */
function outsideReads(): Map<string, string[]> {
  const reads = new Map<string, string[]>();
  for (const file of serverSources()) {
    const source = readFileSync(file, 'utf8');
    if (file === GENERATOR || !source.includes('import.meta.')) continue;
    for (const target of outsidePaths(source, file)) {
      reads.set(target, [...(reads.get(target) ?? []), path.relative(ROOT, file)]);
    }
  }
  return reads;
}

const reads = outsideReads();

describe('files the server reads from outside server/ and shared/', () => {
  it('are found in the source', () => {
    expect([...reads.keys()]).toEqual(
      expect.arrayContaining(['docs/api/openapi.yaml', 'client/dist']),
    );
  });

  it('are shipped and unpacked in the desktop app', () => {
    const { build } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
      build: { files: string[]; asarUnpack: string[] };
    };
    const covers = (patterns: string[], target: string) =>
      patterns.some(
        (p) => p === target || (p.endsWith('/**/*') && `${target}/`.startsWith(p.slice(0, -4))),
      );
    // Electron main passes the client's location in AGENT_HUB_SERVE_CLIENT.
    const targets = [...reads.keys()].filter((target) => target !== 'client/dist');
    expect(targets.filter((t) => !covers(build.files, t))).toEqual([]);
    expect(targets.filter((t) => !covers(build.asarUnpack, t))).toEqual([]);
  });
});

describe('the outside-path scan', () => {
  const file = path.join(SERVER_DIR, 'routes', 'example.ts');
  const scan = (source: string) => outsidePaths(source, file);
  const here = 'const here = path.dirname(fileURLToPath(import.meta.url));';

  it('follows joins, URLs and constants', () => {
    expect(scan(`${here} readFileSync(path.join(here, '..', '..', 'docs', 'a.md'));`)).toEqual([
      'docs/a.md',
    ]);
    expect(scan(`${here} const root = resolve(here, '../..'); join(root, 'ops/x.json');`)).toEqual([
      'ops/x.json',
    ]);
    expect(scan(`new URL('../../scripts/run.mjs', import.meta.url);`)).toEqual(['scripts/run.mjs']);
    expect(scan(`${here} path.join(here, '../../docs', name);`)).toEqual(['docs']);
  });

  it('ignores the repo root, server/ and shared/', () => {
    expect(
      scan(
        `${here} path.join(here, '..', '..'); path.join(here, '../x'); path.join(here, '../../shared/y');`,
      ),
    ).toEqual([]);
  });
});
