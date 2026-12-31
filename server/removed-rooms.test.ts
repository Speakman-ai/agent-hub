import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { expect, it } from 'vitest';

const here = import.meta.dirname;

it('ships no room modules or room routes in the OpenAPI spec', () => {
  const serverFiles = readdirSync(here);
  const routeFiles = readdirSync(path.join(here, 'routes'));
  expect(serverFiles.filter((f) => /^room/.test(f))).toEqual([]);
  expect(routeFiles.filter((f) => /^rooms?\b/.test(f))).toEqual([]);
  const spec = readFileSync(path.join(here, '..', 'docs', 'api', 'openapi.yaml'), 'utf8');
  const paths = spec.split('\n').filter((l) => /^ {2}\/api\//.test(l));
  expect(paths.length).toBeGreaterThan(0);
  expect(paths.filter((p) => /\/rooms?\b/.test(p))).toEqual([]);
});
