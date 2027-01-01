import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  featuresForPath,
  listFeatures,
  loadFeatureMap,
  lookupFeature,
  parseFeatureMap,
  runFeaturesReactStep,
  saveFeatureMap,
  type FeatureMap,
} from './feature-map.js';

const VALID = `version: 1
features:
  - id: kanban-board
    name: Kanban board
    aliases: [board, cards]
    description: Columns of cards for planning project work.
    route: /board
    steps:
      - Click New card
    proof:
      - The card appears in To Do
    paths: [client/src/components/kanban/**, server/routes/board.ts]
  - id: finalize-code-changes
    name: Finalize Code Changes
    route: /session
    steps: [Click Finalize]
    proof: [The review phase starts]
  - id: project-settings
    name: Project settings
    steps: [Open the project menu, Click Settings]
    proof: [The settings form loads]
`;

function mustParse(text: string): FeatureMap {
  const r = parseFeatureMap(text);
  if (!r.ok) throw new Error(`unexpected parse error: ${r.error.message}`);
  return r.map;
}

describe('parseFeatureMap', () => {
  it('parses entries and fills optional fields', () => {
    const map = mustParse(VALID);
    expect(map.features).toHaveLength(3);
    expect(map.features[0]).toMatchObject({
      id: 'kanban-board',
      aliases: ['board', 'cards'],
      route: '/board',
      paths: ['client/src/components/kanban/**', 'server/routes/board.ts'],
    });
    expect(map.features[2]).toMatchObject({
      aliases: [],
      route: null,
      description: null,
      paths: [],
    });
  });

  it('reports a YAML syntax error with its line', () => {
    const r = parseFeatureMap('version: 1\nfeatures:\n  - id: a\n    name: [unclosed\n');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.line).toBeGreaterThanOrEqual(4);
  });

  it('names the line and key path of a schema violation', () => {
    const text = VALID.replace('    proof: [The review phase starts]\n', '    proof: []\n');
    const r = parseFeatureMap(text);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.path).toBe('features.1.proof');
    expect(r.error.line).toBe(17);
    expect(r.error.message).toMatch(/proof/);
  });

  it('points a missing required key at its entry', () => {
    const r = parseFeatureMap('version: 1\nfeatures:\n  - id: x\n    name: X\n    proof: [ok]\n');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.path).toBe('features.0.steps');
    expect(r.error.line).toBe(3);
  });

  it('rejects unknown keys, bad ids, routes without a slash and duplicate ids', () => {
    expect(parseFeatureMap(VALID.replace('    route: /board\n', '    url: /board\n')).ok).toBe(
      false,
    );
    expect(parseFeatureMap(VALID.replace('id: kanban-board', 'id: Kanban Board')).ok).toBe(false);
    expect(parseFeatureMap(VALID.replace('route: /board', 'route: board')).ok).toBe(false);
    const dup = parseFeatureMap(VALID.replace('id: project-settings', 'id: kanban-board'));
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.error.message).toMatch(/duplicate feature id/);
  });

  it('reports an unresolved alias instead of throwing', () => {
    const r = parseFeatureMap('version: 1\nfeatures: *missing\n');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.message).toMatch(/alias|missing/i);
  });

  it('reports runaway alias expansion instead of throwing', () => {
    const lines = ['version: 1', 'a0: &a0 [x, x, x, x, x, x, x, x, x, x]'];
    for (let i = 1; i <= 8; i++) {
      const prev = `*a${i - 1}`;
      lines.push(`a${i}: &a${i} [${Array(10).fill(prev).join(', ')}]`);
    }
    lines.push('features: []');
    const r = parseFeatureMap(lines.join('\n') + '\n');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.message).toMatch(/alias/i);
  });

  it('rejects the reserved id "list", which the REST listing route owns', () => {
    const r = parseFeatureMap(VALID.replace('id: project-settings', 'id: list'));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.path).toBe('features.2.id');
    expect(r.error.message).toMatch(/reserved/);
  });

  it('rejects a wrong version and a non-mapping document', () => {
    expect(parseFeatureMap('version: 2\nfeatures: []\n').ok).toBe(false);
    expect(parseFeatureMap('- just\n- a list\n').ok).toBe(false);
    expect(parseFeatureMap('').ok).toBe(false);
  });
});

describe('lookupFeature', () => {
  const map = mustParse(VALID);

  it('matches an exact id, name or alias first', () => {
    expect(lookupFeature(map, 'kanban-board')[0]).toMatchObject({ score: 100 });
    expect(lookupFeature(map, 'finalize code changes')[0].feature.id).toBe('finalize-code-changes');
    expect(lookupFeature(map, 'Cards')[0].feature.id).toBe('kanban-board');
  });

  it('tolerates partial names and typos', () => {
    expect(lookupFeature(map, 'finalize')[0].feature.id).toBe('finalize-code-changes');
    expect(lookupFeature(map, 'kanban bord')[0].feature.id).toBe('kanban-board');
    expect(lookupFeature(map, 'settings')[0].feature.id).toBe('project-settings');
  });

  it('falls back to description words and returns nothing for noise', () => {
    expect(lookupFeature(map, 'planning')[0].feature.id).toBe('kanban-board');
    expect(lookupFeature(map, 'zzqx')).toEqual([]);
    expect(lookupFeature(map, '   ')).toEqual([]);
  });

  it('lists ids and names only', () => {
    expect(listFeatures(map)).toEqual([
      { id: 'kanban-board', name: 'Kanban board' },
      { id: 'finalize-code-changes', name: 'Finalize Code Changes' },
      { id: 'project-settings', name: 'Project settings' },
    ]);
  });

  it('maps a file path to the features that own it', () => {
    expect(featuresForPath(map, 'client/src/components/kanban/Card.tsx').map((f) => f.id)).toEqual([
      'kanban-board',
    ]);
    expect(featuresForPath(map, './server/routes/board.ts')).toHaveLength(1);
    expect(featuresForPath(map, 'server/routes/board.test.ts')).toHaveLength(0);
  });
});

describe('feature map files', () => {
  let dir = '';
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = '';
  });

  it('treats a missing file as absent, not an error', async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'features-'));
    expect(await loadFeatureMap(dir)).toEqual({
      exists: false,
      content: null,
      map: null,
      error: null,
    });
  });

  it('loads a malformed file as an error instead of throwing', async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'features-'));
    mkdirSync(path.join(dir, '.agent-hub'));
    writeFileSync(path.join(dir, '.agent-hub/features.yaml'), 'version: 1\nfeatures: {bad: 1}\n');
    const r = await loadFeatureMap(dir);
    expect(r.exists).toBe(true);
    expect(r.map).toBeNull();
    expect(r.error?.path).toBe('features');
    expect(r.error?.line).toBe(2);
  });

  it('loads an unresolved alias as an error and refuses to save it', async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'features-'));
    mkdirSync(path.join(dir, '.agent-hub'));
    const text = 'version: 1\nfeatures: *missing\n';
    writeFileSync(path.join(dir, '.agent-hub/features.yaml'), text);
    const r = await loadFeatureMap(dir);
    expect(r).toMatchObject({ exists: true, content: text, map: null });
    expect(r.error?.message).toBeTruthy();
    const saved = await saveFeatureMap(dir, text);
    expect(saved.ok).toBe(false);
    const step = await runFeaturesReactStep(dir, { op: 'list' });
    expect(step.hostDetail).toBe('malformed');
  });

  it('saves only valid content', async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'features-'));
    const bad = await saveFeatureMap(dir, 'version: 1\nfeatures: [1]\n');
    expect(bad.ok).toBe(false);
    expect((await loadFeatureMap(dir)).exists).toBe(false);
    const good = await saveFeatureMap(dir, VALID.trimEnd());
    expect(good.ok).toBe(true);
    expect(readFileSync(path.join(dir, '.agent-hub/features.yaml'), 'utf8')).toBe(VALID);
  });

  it('runs the ReAct lookup, list and error paths', async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'features-'));
    const missing = await runFeaturesReactStep(dir, { op: 'list' });
    expect(missing.hostDetail).toBe('missing');

    await saveFeatureMap(dir, VALID);
    const list = await runFeaturesReactStep(dir, { op: 'list' });
    expect(list.hostExit).toBe(0);
    expect(list.markdown).toContain('- Kanban board (`kanban-board`)');
    expect(list.markdown).not.toContain('Click New card');

    const hit = await runFeaturesReactStep(dir, { op: 'lookup', query: 'the board' });
    expect(hit.hostDetail).toBe('kanban-board');
    expect(hit.markdown).toContain('Route: `/board`');
    expect(hit.markdown).toContain('1. Click New card');
    expect(hit.markdown).toContain('- The card appears in To Do');

    const miss = await runFeaturesReactStep(dir, { op: 'lookup', query: 'zzqx' });
    expect(miss.hostDetail).toBe('no_match');

    writeFileSync(path.join(dir, '.agent-hub/features.yaml'), 'version: 1\nfeatures: [1]\n');
    const broken = await runFeaturesReactStep(dir, { op: 'lookup', query: 'board' });
    expect(broken.hostExit).toBe(1);
    expect(broken.markdown).toMatch(/malformed \(line 2, at `features\.0`\)/);

    expect((await runFeaturesReactStep(null, { op: 'list' })).hostDetail).toBe('no_root');
  });
});

describe('agent-hub feature map', () => {
  const repoRoot = path.resolve(__dirname, '..');

  it('parses, and every literal path it names exists', async () => {
    const loaded = await loadFeatureMap(repoRoot);
    expect(loaded.error).toBeNull();
    const features = loaded.map?.features ?? [];
    expect(features.length).toBeGreaterThanOrEqual(15);
    const missing = features
      .flatMap((f) => f.paths)
      .filter((p) => !/[*?]/.test(p))
      .filter((p) => !existsSync(path.join(repoRoot, p)));
    expect(missing).toEqual([]);
  });
});

describe('the sign-up page', () => {
  const map = (...features: string[]) =>
    parseFeatureMap(
      [
        'version: 1',
        'features:',
        ...features.map((f, i) => `  - {id: f${i}, name: F, steps: [s], proof: [p]${f}}`),
      ].join('\n'),
    );

  it('is the one feature that says so', () => {
    const parsed = map(', route: /, signUp: false', ', route: /join, signUp: true');
    expect(parsed.ok && parsed.map.features.map((f) => f.signUp)).toEqual([false, true]);
    const plain = map(', route: /');
    expect(plain.ok && plain.map.features[0]).not.toHaveProperty('signUp');
  });

  it('is refused twice, or without a route, with the line', () => {
    expect(map(', route: /a, signUp: true', ', route: /b, signUp: true')).toMatchObject({
      ok: false,
      error: { line: 4, path: 'features.1.signUp' },
    });
    expect(map(', signUp: true')).toMatchObject({ ok: false, error: { line: 3 } });
  });
});
