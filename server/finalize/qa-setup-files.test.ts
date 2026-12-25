/** Which edits change what identifies a QA setup, on real commits. */
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { readQaSetupFiles } from './qa-setup-files.js';

type Files = Record<string, string>;

function repo(files: Files) {
  const repoPath = mkdtempSync(path.join(tmpdir(), 'ah-setup-files-'));
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: repoPath,
      encoding: 'utf8',
    }).trim();
  git('init', '-q', '-b', 'main');
  const commit = (changed: Files): string => {
    for (const [name, content] of Object.entries(changed)) {
      mkdirSync(path.dirname(path.join(repoPath, name)), { recursive: true });
      writeFileSync(path.join(repoPath, name), content);
    }
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', 'c');
    return git('rev-parse', 'HEAD');
  };
  return { repoPath, first: commit(files), commit };
}

/** `counts` must change the reading when edited, `ignored` must not. */
async function expectTracked(
  files: Files,
  config: Parameters<typeof readQaSetupFiles>[1],
  { counts, ignored }: { counts: string[]; ignored: string[] },
) {
  const touched = [...counts, ...ignored].filter((f) => !(f in files));
  const { repoPath, first, commit } = repo({
    ...files,
    ...Object.fromEntries(touched.map((f) => [f, '1'])),
  });
  const read = (headSha: string) => readQaSetupFiles({ repoPath, branch: null, headSha }, config);
  let before = await read(first);
  for (const file of [...ignored, ...counts]) {
    const after = await read(commit({ [file]: `${files[file] ?? ''}\n# edited` }));
    if (counts.includes(file)) expect(after, `${file} counts`).not.toEqual(before);
    else expect(after, `${file} is app source`).toEqual(before);
    before = after;
  }
}

const preview = (steps: string[] = []) => ({
  preview: {
    compose: 'c.yml',
    steps: steps.map((run, i) => ({ name: `s${i}`, run })),
  } as never,
});
const seed = (seedCommand: string, over = {}) => ({
  devServer: { startCommand: 'node server.js', seedCommand, ...over },
});

describe('compose files', () => {
  const service = (yaml: string) => `services:\n  db:\n    image: postgres\n${yaml}`;
  const initMount = (volumes: string, rest = '') =>
    [service(`    volumes: ${volumes}\n${rest}`), ['init/01.sql']] as const;

  it.each<[string, readonly [string, readonly string[]]]>([
    ['short mount', initMount('["./init:/docker-entrypoint-initdb.d:ro"]')],
    [
      'long mount',
      initMount('[{ type: bind, source: ./init, target: /docker-entrypoint-initdb.d }]'),
    ],
    [
      'long mount, no dot',
      initMount('[{ type: bind, source: init, target: /docker-entrypoint-initdb.d }]'),
    ],
    ['mount with a default', initMount('["${INIT_DIR:-./init}:/docker-entrypoint-initdb.d"]')],
    ['mount somewhere else', initMount('["./init:/restore"]')],
    [
      'named volume bound to a folder',
      initMount(
        '["d:/docker-entrypoint-initdb.d"]',
        'volumes:\n  d:\n    driver_opts: { type: none, o: bind, device: ./init }\n',
      ),
    ],
    [
      'merged settings',
      [
        `x-db: &db\n  volumes:\n    - type: bind\n      source: ./init\n      target: /docker-entrypoint-initdb.d\nservices:\n  db:\n    <<: *db\n    image: postgres\n`,
        ['init/01.sql'],
      ],
    ],
    [
      'env files, configs and secrets',
      [
        `services:\n  a:\n    image: x\n    env_file: [a.env, { path: b.env }]\nconfigs: { c: { file: ./conf/c.conf } }\nsecrets: { s: { file: ./s.txt } }\n`,
        ['a.env', 'b.env', 'conf/c.conf', 's.txt', '.env'],
      ],
    ],
  ])('count what a %s brings in', async (_name, [compose, counts]) => {
    await expectTracked({ 'c.yml': compose }, preview(), {
      counts: ['c.yml', ...counts],
      ignored: ['src/app.ts'],
    });
  });

  it('follow includes, with their own base folder, and extends', async () => {
    await expectTracked(
      {
        'c.yml':
          'include:\n  - more/m.yml\n  - { path: [p/p.yml], project_directory: base }\nservices:\n  a: { extends: { file: e/e.yml, service: a } }\n',
        'more/m.yml': 'services: { m: { image: x, env_file: m.env } }',
        'p/p.yml': 'services: { p: { image: x, env_file: p.env } }',
        'e/e.yml': 'services: { a: { image: x, env_file: e.env } }',
      },
      preview(),
      {
        counts: ['more/m.yml', 'more/m.env', 'p/p.yml', 'base/p.env', 'e/e.yml', 'e/e.env'],
        ignored: ['p/p.env', 'more/other'],
      },
    );
  });

  it('count what a wildcard picks at the root of the repo, and not the rest of it', async () => {
    await expectTracked(
      {
        'c.yml': 'services:\n  db:\n    build: .\n',
        Dockerfile: 'FROM postgres\nCOPY *.sql /docker-entrypoint-initdb.d/\n',
      },
      preview(),
      { counts: ['01.sql'], ignored: ['README.md', 'src/app.ts', 'src/query.sql'] },
    );
  });

  it('count the folder a wildcard in a Dockerfile copies from', async () => {
    await expectTracked(
      {
        'c.yml': 'services:\n  db:\n    build: ./db\n  search:\n    build: ./search\n',
        'db/Dockerfile': 'FROM postgres\nCOPY sql/*.sql /docker-entrypoint-initdb.d/\n',
        'search/Dockerfile': 'FROM postgres\nADD ["0?.sql", "/docker-entrypoint-initdb.d/"]\n',
      },
      preview(),
      { counts: ['db/sql/1.sql', 'search/01.sql'], ignored: ['db/README.md', 'src/app.ts'] },
    );
  });

  it('tell the app source from data, also in a built image', async () => {
    await expectTracked(
      {
        'c.yml':
          'services:\n  app:\n    build: { context: ., dockerfile: docker/Dockerfile }\n    volumes: ["./:/app", "./src:/app/src", "./seeds:/app/seeds", "./big:/data"]\n  web:\n    image: node\n    working_dir: /w\n    volumes: [{ type: bind, source: ./web, target: /w }]\n  db:\n    build: ./db\n',
        'docker/Dockerfile': 'FROM node\nWORKDIR /app\nCOPY . .\n',
        'db/Dockerfile': 'FROM postgres\nCOPY sql/ \\\n  /docker-entrypoint-initdb.d/\n',
      },
      preview(),
      {
        counts: ['docker/Dockerfile', 'db/Dockerfile', 'db/sql/1.sql', 'seeds/a.json', 'big/x'],
        ignored: ['src/app.ts', 'web/index.js', 'README.md'],
      },
    );
  });
});

describe('seed commands', () => {
  it.each<[string, Files, string[], string[]]>([
    ['psql -f db/seeds/all.sql', {}, ['db/seeds/all.sql'], ['db/other.ts']],
    ['dbmate --migrations-dir db/migrations up', {}, ['db/migrations/1.sql'], ['db/other.ts']],
    ['cd backend && loader ./seeds', {}, ['backend/seeds/1.json'], ['backend/app.py']],
    ['python -m backend.seed', {}, ['backend/seed.py'], ['backend/app.py']],
    ['loader fixtures', {}, ['fixtures/1.json'], ['app.py']],
    ['bin/rails db:seed', {}, ['db/seeds.rb'], ['app/models/a.rb']],
    ['make seed', { Makefile: 'seed:\n\tpsql < sql/s.sql\n' }, ['Makefile', 'sql/s.sql'], ['a.c']],
    [
      'sh scripts/seed.sh',
      { 'scripts/seed.sh': 'cd db\n./load < dump.sql\n' },
      ['scripts/seed.sh', 'db/dump.sql'],
      ['db/other.ts'],
    ],
    [
      'npx prisma db seed',
      { 'package.json': '{"prisma":{"seed":"tsx data/s.ts","schema":"orm/x.prisma"}}' },
      ['prisma/schema.prisma', 'data/s.ts', 'orm/x.prisma'],
      ['src/a.ts'],
    ],
    [
      'bunx prisma migrate reset',
      { 'prisma.config.ts': "export default { migrations: { seed: 'tsx data/s.ts' } }" },
      ['prisma.config.ts', 'data/s.ts'],
      ['src/a.ts'],
    ],
    [
      'npx knex seed:run',
      { 'knexfile.js': "module.exports = { seeds: { directory: './db/start' } }" },
      ['knexfile.js', 'db/start/1.js'],
      ['db/other.ts'],
    ],
    [
      'npx turbo seed',
      { 'packages/api/package.json': '{"scripts":{"seed":"node load.js"}}' },
      ['packages/api/load.js'],
      ['packages/api/a.js', 'packages/web/a.js'],
    ],
    [
      'npm run seed --workspace api',
      {
        'package.json': '{"scripts":{"seed":"echo all"}}',
        'packages/api/package.json': '{"scripts":{"seed":"node load.js"}}',
      },
      ['packages/api/load.js'],
      ['packages/api/a.js'],
    ],
    [
      'node --run seed',
      { 'package.json': '{"scripts":{"seed":"node s.js","preseed":"node p.js"}}' },
      ['s.js', 'p.js'],
      ['a.js'],
    ],
    [
      'composer seed',
      { 'composer.json': '{"scripts":{"seed":["php s.php"]}}' },
      ['s.php'],
      ['a.php'],
    ],
    ['cat db/seeds/*.sql | psql', {}, ['db/seeds/1.sql'], ['db/other.ts']],
    ['psql -fdb/dump.sql', {}, ['db/dump.sql'], ['db/other.ts']],
    ['docker cp db/dump.sql db:/tmp/', {}, ['db/dump.sql'], ['a.ts']],
    ['docker compose exec app sh /app/bin/s.sh', { 'c.yml': '{}' }, ['bin/s.sh'], ['a.ts']],
    [
      './tools/seed',
      {
        'tools/seed':
          '#!/usr/bin/env bash\ncd "$(dirname "$0")/.."\npsql < "$ROOT/sql/a.sql"\nload "$(dirname "$0")/b.sql"\ndbmate -d db/migrations up\n',
      },
      ['tools/seed', 'sql/a.sql', 'tools/b.sql', 'db/migrations/1.sql'],
      ['db/other.ts'],
    ],
    [
      'docker compose --env-file conf/qa -f d/a.yml -f d/x/b.yml run seed',
      { 'd/a.yml': '{}', 'd/x/b.yml': 'services: { b: { image: x, env_file: b.env } }' },
      ['conf/qa', 'd/a.yml', 'd/x/b.yml', 'd/b.env'],
      ['src/a.ts'],
    ],
  ])('count what they load: %s', async (run, files, counts, ignored) => {
    await expectTracked(files, seed(run), { counts, ignored });
    if (!run.includes('cd ')) {
      await expectTracked({ 'c.yml': '{}', ...files }, preview([run]), { counts, ignored });
    }
  });

  it('count the seed command itself, wherever it is set', async () => {
    const at = async (files: Files) => {
      const { repoPath, first } = repo(files);
      return readQaSetupFiles(
        { repoPath, branch: null, headSha: first },
        seed('npx prisma db seed'),
      );
    };
    const prisma = (command: string, version = '1') => ({
      'package.json': JSON.stringify({ version, prisma: { seed: command } }),
    });
    expect(await at(prisma('tsx a.ts'))).not.toEqual(await at(prisma('tsx a.ts --all')));
    expect(await at(prisma('tsx a.ts'))).toEqual(await at(prisma('tsx a.ts', '2')));
  });

  it('find the compose file a workspace script starts', async () => {
    const files = {
      'packages/api/package.json': '{"scripts":{"dev":"docker compose up"}}',
      'packages/api/compose.yml': '{}',
    };
    const config = { devServer: { startCommand: 'npx turbo dev' } };
    await expectTracked(files, config, {
      counts: ['packages/api/compose.yml'],
      ignored: ['packages/api/a.js'],
    });
  });

  it('do not take the files of a start or build command for data', async () => {
    const config = seed('node db/seed.js', {
      buildCommand: 'tsc -p src',
      env: { COMPOSE_FILE: 'infra/c.yml' },
    });
    await expectTracked(
      { 'infra/c.yml': 'services: { a: { image: x, env_file: a.env } }' },
      config,
      {
        counts: ['db/seed.js', 'infra/c.yml', 'infra/a.env'],
        ignored: ['server.js', 'src/a.ts'],
      },
    );
  });
});

it('rejects an unknown commit', async () => {
  const { repoPath } = repo({});
  await expect(
    readQaSetupFiles({ repoPath, branch: null, headSha: 'a'.repeat(40) }, preview()),
  ).rejects.toThrow();
});
