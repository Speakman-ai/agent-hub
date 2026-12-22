import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  isAppNavigation,
  mainWindowUrl,
  shouldQuitWhenAllWindowsClosed,
} from './main-window-url.js';
import { stripComments } from '../shared/sourceComments.js';

const here = path.dirname(fileURLToPath(import.meta.url));

describe('main window URL', () => {
  it('always loads the bundled local server, or Vite in development', () => {
    expect(mainWindowUrl({ isDev: false, port: 3051 })).toBe('http://localhost:3051');
    expect(mainWindowUrl({ isDev: false, port: 4123 })).toBe('http://localhost:4123');
    expect(mainWindowUrl({ isDev: true, port: 3051 })).toBe('http://localhost:3050');
  });

  it('keeps navigation on the local UI and sends Hub pages out', () => {
    const opts = { isDev: false, port: 3051 };
    expect(isAppNavigation('http://localhost:3051/#/hub', opts)).toBe(true);
    expect(isAppNavigation('https://hub.example.com/', opts)).toBe(false);
    expect(isAppNavigation('http://localhost:30510/', opts)).toBe(false);
    expect(isAppNavigation('http://localhost:3050/', opts)).toBe(false);
    expect(isAppNavigation('http://localhost:3050/', { ...opts, isDev: true })).toBe(true);
    expect(isAppNavigation('not a url', opts)).toBe(false);
  });

  it('ignores a saved remote-mode connection: main never reads it to load the window', () => {
    const main = stripComments('main.ts', readFileSync(path.join(here, 'main.ts'), 'utf8'));
    expect(main).not.toMatch(/mode\s*===\s*'remote'/);
    expect(main).not.toContain('remoteUrl');
    expect(main).not.toContain("'get-connection-config'");
    expect(main).not.toContain("'navigate-to-org'");
  });
});

describe('quitting when all windows close', () => {
  it('keeps the app running while only startup helper windows have existed', () => {
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      expect(shouldQuitWhenAllWindowsClosed({ platform, mainWindowCreated: false })).toBe(false);
    }
    expect(shouldQuitWhenAllWindowsClosed({ platform: 'win32', mainWindowCreated: true })).toBe(
      true,
    );
    expect(shouldQuitWhenAllWindowsClosed({ platform: 'linux', mainWindowCreated: true })).toBe(
      true,
    );
    expect(shouldQuitWhenAllWindowsClosed({ platform: 'darwin', mainWindowCreated: true })).toBe(
      false,
    );
  });

  it('main runs the migration, with its hidden window, before the main window counts', () => {
    const main = stripComments('main.ts', readFileSync(path.join(here, 'main.ts'), 'utf8'));
    const migration = main.indexOf('await runRemoteModeMigration()');
    const created = main.indexOf('mainWindowCreated = true;');
    expect(migration).toBeGreaterThan(-1);
    expect(created).toBeGreaterThan(migration);
    expect(main.slice(created - 40, created)).toContain('createWindow();');
    expect(main).toMatch(
      /window-all-closed[\s\S]{0,120}shouldQuitWhenAllWindowsClosed\(\{ platform: process\.platform, mainWindowCreated \}\)/,
    );
  });
});
