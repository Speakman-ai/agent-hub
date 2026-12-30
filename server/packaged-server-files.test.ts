import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * The server runs from source in a Docker image and in the desktop app, and
 * each ships only the files it lists. A file the server reads from elsewhere in
 * the repo works in a checkout and is silently missing there. These tests find
 * such paths in the server source and check that every package carries them.
 */

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(SERVER_DIR);
const IMAGE_ROOT = '/app';

const SKIP_DIRS = new Set(['node_modules', 'test', 'default-skills', 'templates', 'uploads']);

// Run by a developer to write the spec, never by the server.
const GENERATOR = path.join(SERVER_DIR, 'openapi', 'generate.ts');

function serverSources(dir = SERVER_DIR): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return SKIP_DIRS.has(entry.name) ? [] : serverSources(full);
    return /\.(ts|mjs)$/.test(entry.name) && !/\.test\.|\.d\.ts$/.test(entry.name) ? [full] : [];
  });
}

/**
 * Repo paths outside server/ and shared/ that `source` builds from its own
 * location: `path.join(__dirname, '..', 'x')`, `new URL('../x', import.meta.url)`,
 * and the same through constants of that file. The repo root itself is left out,
 * since it is only used as a working directory.
 */
function outsidePaths(source: string, file: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const constants = new Map<string, string>();
  const found = new Set<string>();

  const evaluate = (node: ts.Expression): string | null => {
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isIdentifier(node)) return constants.get(node.text) ?? null;
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) {
      return evaluate(node.expression);
    }
    if (ts.isPropertyAccessExpression(node)) {
      const text = node.getText(sf);
      if (text === 'import.meta.url' || text === 'import.meta.filename') return file;
      if (text === 'import.meta.dirname') return path.dirname(file);
      return /\.(href|pathname)$/.test(text) ? evaluate(node.expression) : null;
    }
    if (ts.isNewExpression(node) && node.expression.getText(sf) === 'URL') {
      const [target, base] = (node.arguments ?? []).map(evaluate);
      return target && base && path.isAbsolute(base)
        ? path.resolve(path.dirname(base), target)
        : null;
    }
    if (!ts.isCallExpression(node)) return null;
    const name = node.expression.getText(sf).split('.').pop();
    const args = node.arguments.map(evaluate);
    if (name === 'fileURLToPath') return args[0] ?? null;
    if (name === 'dirname') return args[0] ? path.dirname(args[0]) : null;
    if (name !== 'join' && name !== 'resolve') return null;
    if (!args[0] || !path.isAbsolute(args[0])) return null;
    // Stop at the first part only known at runtime: its folder is what must ship.
    const unknown = args.indexOf(null);
    const known = (unknown === -1 ? args : args.slice(0, unknown)) as string[];
    return path.resolve(...known);
  };

  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const value = evaluate(node.initializer);
      if (value) constants.set(node.name.text, value);
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const value = evaluate(node);
      if (value && path.isAbsolute(value)) {
        const rel = path.relative(ROOT, value).split(path.sep).join('/');
        if (rel && !rel.startsWith('..') && !/^(server|shared)(\/|$)/.test(rel)) found.add(rel);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [...found];
}

/** Outside path to the server files that use it. */
function outsideReads(): Map<string, string[]> {
  const reads = new Map<string, string[]>();
  for (const file of serverSources()) {
    const source = readFileSync(file, 'utf8');
    if (file === GENERATOR || !source.includes('import.meta.')) continue;
    for (const target of outsidePaths(source, file)) {
      reads.set(target, [...(reads.get(target) ?? []), path.relative(ROOT, file)]);
    }
  }
  return reads;
}

interface ImageStage {
  name: string;
  runsServer: boolean;
  copies: Array<{ src: string; dest: string }>;
}

function parseStages(dockerfile: string): ImageStage[] {
  const stages: ImageStage[] = [];
  let workdir = '/';
  for (const line of dockerfile.replace(/\\\r?\n/g, ' ').split('\n')) {
    const [instruction = '', ...rest] = line.trim().split(/\s+/);
    const stage = stages.at(-1);
    if (instruction === 'FROM') {
      stages.push({ name: rest[2] ?? rest[0], runsServer: false, copies: [] });
      workdir = '/';
    } else if (instruction === 'WORKDIR') {
      workdir = path.posix.resolve(workdir, rest[0]);
    } else if (instruction === 'CMD' && stage) {
      stage.runsServer = /\bindex\.ts\b/.test(line);
    } else if (instruction === 'COPY' && stage) {
      const paths = rest.filter((arg) => !arg.startsWith('--'));
      const dest = paths.pop() ?? '';
      const resolved = path.posix.resolve(workdir, dest);
      for (const raw of paths) {
        const src = path.posix.normalize(raw).replace(/^\/app\//, '');
        // `COPY a/file ./` keeps the name; a folder's contents go straight in.
        const intoFolder = /(^\.|\/)$/.test(dest) && /\.[^/]+$/.test(src);
        stage.copies.push({
          src: src.replace(/\/$/, ''),
          dest: intoFolder ? path.posix.join(resolved, path.posix.basename(src)) : resolved,
        });
      }
    }
  }
  return stages;
}

/** Whether the stage has repo path `target` where the server looks for it. */
function stageHas(stage: ImageStage, target: string): boolean {
  return stage.copies.some(
    ({ src, dest }) =>
      (target === src || target.startsWith(`${src}/`)) &&
      dest + target.slice(src.length) === `${IMAGE_ROOT}/${target}`,
  );
}

const reads = outsideReads();
const stages = parseStages(readFileSync(path.join(SERVER_DIR, 'Dockerfile'), 'utf8'));
const serverStages = stages.filter((stage) => stage.runsServer);

describe('files the server reads from outside server/ and shared/', () => {
  it('are found in the source, and so are the image stages that run the server', () => {
    expect([...reads.keys()]).toEqual(
      expect.arrayContaining(['docs/api/openapi.yaml', 'client/dist']),
    );
    expect(serverStages.map((stage) => stage.name)).toEqual(['preview', 'runtime']);
  });

  it.each(serverStages.map((stage) => [stage.name, stage] as const))(
    'are copied into the %s image stage',
    (name, stage) => {
      const missing = [...reads]
        .filter(([target]) => !stageHas(stage, target))
        .map(([target, files]) => `${target} (read by ${files.join(', ')})`);
      expect(
        missing,
        `Add a COPY for each of these to the "${name}" stage of server/Dockerfile`,
      ).toEqual([]);
    },
  );

  it('are shipped and unpacked in the desktop app', () => {
    const { build } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
      build: { files: string[]; asarUnpack: string[] };
    };
    const covers = (patterns: string[], target: string) =>
      patterns.some(
        (p) => p === target || (p.endsWith('/**/*') && `${target}/`.startsWith(p.slice(0, -4))),
      );
    // Electron main passes the client's location in AGENT_HUB_SERVE_CLIENT.
    const targets = [...reads.keys()].filter((target) => target !== 'client/dist');
    expect(targets.filter((t) => !covers(build.files, t))).toEqual([]);
    expect(targets.filter((t) => !covers(build.asarUnpack, t))).toEqual([]);
  });
});

describe('the outside-path scan', () => {
  const file = path.join(SERVER_DIR, 'routes', 'example.ts');
  const scan = (source: string) => outsidePaths(source, file);
  const here = 'const here = path.dirname(fileURLToPath(import.meta.url));';

  it('follows joins, URLs and constants', () => {
    expect(scan(`${here} readFileSync(path.join(here, '..', '..', 'docs', 'a.md'));`)).toEqual([
      'docs/a.md',
    ]);
    expect(scan(`${here} const root = resolve(here, '../..'); join(root, 'ops/x.json');`)).toEqual([
      'ops/x.json',
    ]);
    expect(scan(`new URL('../../scripts/run.mjs', import.meta.url);`)).toEqual(['scripts/run.mjs']);
    expect(scan(`${here} path.join(here, '../../docs', name);`)).toEqual(['docs']);
  });

  it('ignores the repo root, server/ and shared/', () => {
    expect(
      scan(
        `${here} path.join(here, '..', '..'); path.join(here, '../x'); path.join(here, '../../shared/y');`,
      ),
    ).toEqual([]);
  });
});

describe('the Dockerfile reader', () => {
  const stage = (lines: string) =>
    parseStages(`FROM node AS app\nWORKDIR /app\n${lines}\nCMD ["tsx", "index.ts"]`)[0];

  it('accepts a file copied by itself or with its folder', () => {
    for (const copy of [
      'COPY docs/api/openapi.yaml ./docs/api/openapi.yaml',
      'COPY docs/api/openapi.yaml ./docs/api/',
      'COPY --from=build /app/docs ./docs',
      'COPY docs/ ./docs/',
    ]) {
      expect(stageHas(stage(copy), 'docs/api/openapi.yaml'), copy).toBe(true);
    }
  });

  it('refuses a stage without the file, or with it somewhere else', () => {
    for (const copy of ['COPY server ./server', 'COPY docs/api/openapi.yaml ./openapi.yaml']) {
      expect(stageHas(stage(copy), 'docs/api/openapi.yaml'), copy).toBe(false);
    }
  });
});
