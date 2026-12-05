import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { desktopServerHost } from './local-network-host.js';

let dir: string;
const settingsFile = () => path.join(dir, 'local-network.json');
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'desktop-host-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('desktopServerHost', () => {
  it('binds loopback on a fresh install, even with AGENT_HUB_HOST=0.0.0.0', () => {
    expect(desktopServerHost(dir, '0.0.0.0')).toBe('127.0.0.1');
    expect(JSON.parse(readFileSync(settingsFile(), 'utf8')).networkAccess).toBe(false);
  });

  it('binds all interfaces when network access is on', () => {
    writeFileSync(settingsFile(), JSON.stringify({ networkAccess: true }));
    expect(desktopServerHost(dir, undefined)).toBe('0.0.0.0');
  });

  it('keeps network access for an install that predates the setting, with the notice', () => {
    writeFileSync(path.join(dir, 'agent-hub.db'), '');
    expect(desktopServerHost(dir, undefined)).toBe('0.0.0.0');
    const written = JSON.parse(readFileSync(settingsFile(), 'utf8'));
    expect(written).toMatchObject({ networkAccess: true, upgradeNoticePending: true });
  });

  it('decides once: a later launch reads the file instead of re-checking the database', () => {
    desktopServerHost(dir, undefined);
    writeFileSync(path.join(dir, 'agent-hub.db'), '');
    expect(existsSync(settingsFile())).toBe(true);
    expect(desktopServerHost(dir, undefined)).toBe('127.0.0.1');
  });

  it('falls back to loopback on a corrupt settings file', () => {
    writeFileSync(settingsFile(), 'not json');
    expect(desktopServerHost(dir, '0.0.0.0')).toBe('127.0.0.1');
  });
});
