import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

// The old Tailwind blue-gray steps (gray-950..gray-400). Mobile draws grays
// from the shared tokens, which are neutral, so these must not come back as
// literals.
const BLUE_GRAY = [
  [3, 7, 18],
  [17, 24, 39],
  [31, 41, 55],
  [55, 65, 81],
  [75, 85, 99],
  [107, 114, 128],
  [156, 163, 175],
];
const HEX = BLUE_GRAY.map((rgb) => `#${rgb.map((c) => c.toString(16).padStart(2, '0')).join('')}`);

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sources(full);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [full] : [];
  });
}

describe('mobile grays', () => {
  it('has no blue-gray color literals', () => {
    const root = path.resolve(__dirname, '..');
    const hits: string[] = [];
    for (const file of sources(root)) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/g)) {
        const rgb = [+m[1], +m[2], +m[3]];
        if (BLUE_GRAY.some((g) => g.every((c, i) => c === rgb[i]))) {
          hits.push(`${path.relative(root, file)}: ${m[0]}`);
        }
      }
      for (const hex of HEX.slice(0, 5)) {
        if (text.toLowerCase().includes(`'${hex}'`))
          hits.push(`${path.relative(root, file)}: ${hex}`);
      }
    }
    expect(hits).toEqual([]);
  });
});
