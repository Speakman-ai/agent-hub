import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { stripComments } from '@shared/sourceComments';

// Multi-agent sessions exist only for the Finalize reviewer, so neither web
// (and the desktop app, which renders it) nor mobile may offer UI to create,
// configure or label them, and nothing may bring back conference rooms.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SOURCE_DIRS = ['client/src', 'mobile/src'];
const FORBIDDEN: Array<[string, RegExp]> = [
  ['roster panel', /SessionAgentsPanel/],
  ['agent picker', /sessionAgentPicker/],
  ['add/remove participant API', /\b(add|remove)SessionAgent\b|setSessionAgent(Model|Engine)\b/],
  ['round banner', /Multi-agent round in progress/i],
  ['advisor labels', /Advisors \(read-only\)|advisor_count/],
  ['conference rooms', /conference room|RoomChat|roomExport|formatRoomExport/i],
];

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules') continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|tsx|js|jsx)$/.test(name) && !/\.test\.(ts|tsx|js|jsx)$/.test(name))
      out.push(full);
  }
  return out;
}

describe('multi-agent and conference-room UI is gone', () => {
  const files = SOURCE_DIRS.flatMap((d) => sourceFiles(path.join(root, d)));

  it('scans the web and mobile sources', () => {
    expect(files.length).toBeGreaterThan(100);
  });

  for (const [label, pattern] of FORBIDDEN) {
    it(`has no ${label}`, () => {
      const hits = files.filter((f) => {
        const text = readFileSync(f, 'utf8');
        // Only parse a file whose raw text already matches.
        return pattern.test(text) && pattern.test(stripComments(f, text));
      });
      expect(hits.map((f) => path.relative(root, f))).toEqual([]);
    });
  }
});
