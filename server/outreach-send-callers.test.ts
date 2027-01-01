/**
 * A community post has no way out of the Hub: one file calls what sends outreach, and its
 * one sender has no case for a post.
 */
import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { expect, it } from 'vitest';

const serverDir = import.meta.dirname;
const read = (file: string) => readFileSync(path.join(serverDir, file), 'utf8');

it('sends outreach from outreach-send.ts only', () => {
  const callers = readdirSync(serverDir, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    .filter((f) => !/(^|[\\/])(node_modules|test|preview-fixture)[\\/]/.test(f))
    .filter((f) =>
      /outreachPlatform\.(sendMessage|submitEntry|submitAnnouncement)|import \{[^}]*\b(sendFromGmail|submitDirectoryEntry)\b/.test(
        read(f),
      ),
    )
    .sort();
  expect(callers, 'Outreach leaves through deliver() in outreach-send.ts, which checks it').toEqual(
    ['outreach-platform.ts', 'outreach-send.ts'],
  );
});

it('has no case for a community post where it sends', () => {
  const source = read('outreach-send.ts');
  const deliver = source.slice(
    source.indexOf('async function deliver('),
    source.indexOf('/** An announcement is on its way'),
  );
  expect([...deliver.matchAll(/case '([a-z_]+)'/g)].map((m) => m[1])).toEqual([
    ...['message', 'directory', 'announcement'],
  ]);
});
