import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { stripComments } from '@shared/sourceComments';

// The main `expo-file-system` module still exports the old function API
// (`readAsStringAsync`, `writeAsStringAsync`, ...), but every one of them
// throws at runtime. Code that uses them must import `expo-file-system/legacy`.
// TypeScript can't catch this because the throwing stubs keep their types.

const mobileRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function legacyStubNames(): string[] {
  const dts = readFileSync(
    path.join(mobileRoot, 'node_modules/expo-file-system/build/legacyWarnings.d.ts'),
    'utf8',
  );
  return [...dts.matchAll(/export declare function (\w+)/g)].map((m) => m[1]);
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    if (!/\.(ts|tsx)$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name)) return [];
    return [full];
  });
}

describe('expo-file-system imports', () => {
  it('finds the throwing legacy stubs in the installed package', () => {
    expect(legacyStubNames()).toEqual(
      expect.arrayContaining(['readAsStringAsync', 'writeAsStringAsync']),
    );
  });

  it('never calls a throwing legacy stub through the main module', () => {
    const stubs = legacyStubNames();
    const files = [...sourceFiles(path.join(mobileRoot, 'src')), path.join(mobileRoot, 'App.tsx')];
    const offenders: string[] = [];
    for (const file of files) {
      const raw = readFileSync(file, 'utf8');
      if (!raw.includes('expo-file-system')) continue;
      const src = stripComments(file, raw);
      // Namespace bindings: `import * as X from`, `const X = ... import(...)`,
      // and `const X = ... require(...)` of the main module.
      const bindings = [
        ...src.matchAll(/import \* as (\w+) from 'expo-file-system';/g),
        ...src.matchAll(
          /(?:const|let|var)\s+(\w+)\s*=[^;]*?\b(?:import|require)\(\s*['"]expo-file-system['"]\s*\)/g,
        ),
      ].map((m) => m[1]);
      for (const binding of bindings) {
        for (const name of stubs) {
          if (new RegExp(`\\b${binding}\\.${name}\\b`).test(src)) {
            offenders.push(`${path.relative(mobileRoot, file)}: ${binding}.${name}`);
          }
        }
      }
      // Named bindings: `import { x } from` and `const { x } = ... import(...)`.
      const namedLists = [
        ...src.matchAll(/import \{([^}]*)\} from 'expo-file-system';/g),
        ...src.matchAll(
          /(?:const|let|var)\s*\{([^}]*)\}\s*=[^;]*?\b(?:import|require)\(\s*['"]expo-file-system['"]\s*\)/g,
        ),
      ].map((m) => m[1]);
      for (const list of namedLists) {
        for (const name of list.split(',').map((n) => n.trim().split(/\s*(?:\bas\b|:)\s*/)[0])) {
          if (stubs.includes(name)) offenders.push(`${path.relative(mobileRoot, file)}: ${name}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
