import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { stripComments } from '@shared/sourceComments';

// Tailwind's stock gray and slate steps are blue-tinted. The client's grays
// come from the neutral theme variables, so these must not come back as
// literals.
const BLUE_GRAY_HEX = [
  '030712',
  '111827',
  '1f2937',
  '374151',
  '4b5563',
  '6b7280',
  '9ca3af',
  'd1d5db',
  'e5e7eb',
  'f3f4f6',
  '1a1d27',
  '0f172a',
  '1e293b',
  '334155',
  '475569',
  '64748b',
  '94a3b8',
  'cbd5e1',
];
const BLUE_GRAY_RGB = BLUE_GRAY_HEX.map((h) =>
  [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)).join(','),
);

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sources(full);
    return /\.(tsx?|css)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [full] : [];
  });
}

describe('client grays', () => {
  it('has no blue-gray color literals', () => {
    const root = path.resolve(__dirname, '..');
    const hits: string[] = [];
    for (const file of sources(root)) {
      const raw = readFileSync(file, 'utf8');
      const text = file.endsWith('.css')
        ? raw.replace(/\/\*[\s\S]*?\*\//g, '')
        : /#[0-9a-fA-F]{6}\b|rgba?\(/.test(raw)
          ? stripComments(file, raw)
          : '';
      for (const m of text.matchAll(/#([0-9a-fA-F]{6})\b/g)) {
        if (BLUE_GRAY_HEX.includes(m[1].toLowerCase())) hits.push(`${file}: ${m[0]}`);
      }
      for (const m of text.matchAll(/rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/g)) {
        if (BLUE_GRAY_RGB.includes(`${m[1]},${m[2]},${m[3]}`)) hits.push(`${file}: ${m[0]}`);
      }
    }
    expect(hits).toEqual([]);
  });
});
