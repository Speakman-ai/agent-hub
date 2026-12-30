import '../test/setup.js';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initOrgsDb, setOrgsDbPathForTests } from '../orgs.js';
import { readProductionDatabase } from '../preview/production-database.js';
import { checkProductionDatabase } from '../setup-status/production-database.js';
import { databaseBackupText, databaseSizeText } from '../../shared/utils/productionDatabase.js';
import { seedProductionDatabase } from './production-database.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'database-fixture-'));
  setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
  initOrgsDb();
});
afterEach(() => {
  setOrgsDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

it('shows what the feature map says, and a second run changes nothing', () => {
  const now = Date.now();
  const read = (id: string) => {
    seedProductionDatabase(id, undefined, now);
    return { ...readProductionDatabase(id), canManage: true };
  };
  const paused = read('self-running-paused');
  expect(paused).toMatchObject({ state: 'ready', drill: { ok: true } });
  expect(databaseSizeText(paused)).toBe('212 MiB of 5 GiB (4%)');
  expect(databaseBackupText(paused)).toContain('kept for');
  expect(paused.databases.map((d) => d.active)).toEqual([true, false]);
  expect(read('self-running-paused')).toEqual(paused);
  const settings = read('self-running-settings');
  expect(databaseSizeText(settings)).toBe('4.3 GiB of 5 GiB (86%)');
  expect(settings.restores[0]!.state).toBe('failed');
  expect(read('self-running-active').state).toBe('waiting');
  expect(read('self-running-supervised').state).toBe('failed');
  expect(read('ordinary-cursor').state).toBe('none');
  expect(
    ['paused', 'settings', 'active', 'supervised'].map(
      (id) => checkProductionDatabase(`self-running-${id}`).state,
    ),
  ).toEqual(['ready', 'failing', 'missing', 'failing']);
});
