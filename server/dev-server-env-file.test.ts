/**
 * `npm run dev` on a Mac that also runs the installed desktop app collides on
 * port 3051. The dev server scripts load a gitignored
 * `server/.env.development.local` so one checkout can move its API port (and
 * point the Vite proxy at it with `client/.env.development.local`) without
 * changing any other checkout or deployment.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const scripts: Record<string, string> =
  JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).scripts ?? {};

describe('dev server per-checkout env file', () => {
  it.each(['dev:server', 'dev:server:local'])(
    '%s loads server/.env.development.local when present',
    (name) => {
      expect(scripts[name]).toMatch(/^cd server && /);
      expect(scripts[name]).toContain('--env-file-if-exists=.env.development.local');
    },
  );

  it('keeps the env file out of git', () => {
    const out = execFileSync('git', ['check-ignore', 'server/.env.development.local'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    expect(out.trim()).toBe('server/.env.development.local');
  });
});
