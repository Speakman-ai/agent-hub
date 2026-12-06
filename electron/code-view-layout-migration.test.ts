import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createChatLayoutMigration } from './code-view-layout-migration.js';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function setup(content: string) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'chat-layout-'));
  dirs.push(dir);
  const file = path.join(dir, 'code-mode-layout.json');
  writeFileSync(file, content);
  return { dir, file, migration: createChatLayoutMigration(dir) };
}
describe('retiring native panel persistence', () => {
  it('keeps the width until acknowledged, deleting only the obsolete file', () => {
    const { dir, file, migration } = setup('{"panelWidth":512}');
    const preserved = ['code-mode-browser.json', 'code-mode-browser-masking.json', 'settings.json'];
    for (const name of preserved) writeFileSync(path.join(dir, name), 'keep');
    expect(migration.width()).toBe(512);
    expect(existsSync(file)).toBe(true);
    migration.complete();
    migration.complete();
    expect(existsSync(file)).toBe(false);
    for (const name of preserved) expect(readFileSync(path.join(dir, name), 'utf8')).toBe('keep');
    expect(migration.width()).toBe(512);
    expect(createChatLayoutMigration(dir).width()).toBeNull();
  });
  it.each([
    'null',
    '{}',
    '{"panelWidth":"wide"}',
    '{"panelWidth":-1}',
    '{"panelWidth":1e999}',
    'broken',
  ])('ignores malformed width %s', (content) => {
    expect(setup(content).migration.width()).toBeNull();
  });
});
