import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { scanQaSetupRepo } from './qa-setup-scan.js';

const roots: string[] = [];
function repo(files: Record<string, string | object>): string {
  const root = mkdtempSync(path.join(tmpdir(), 'ah-qa-scan-'));
  roots.push(root);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(
      path.join(root, name),
      typeof content === 'string' ? content : JSON.stringify(content),
    );
  }
  return root;
}
const scan = (files: Record<string, string | object>) => scanQaSetupRepo(repo(files));

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('scanQaSetupRepo', () => {
  it('reads a Node app with Prisma', () => {
    const s = scan({
      'package.json': {
        scripts: { dev: 'next dev', 'db:migrate:create': 'x' },
        dependencies: { next: '15', '@prisma/client': '6' },
        prisma: { seed: 'tsx prisma/seed.ts' },
      },
      'prisma/schema.prisma': 'datasource db {\n  provider = "postgresql"\n  url = env("X")\n}',
      'prisma/migrations/1_init/migration.sql': 'create table a();',
      'prisma/seed.ts': '',
      'node_modules/mysql2/package.json': { dependencies: { mysql2: '1' } },
    });
    expect(s).toMatchObject({ empty: false, featureMap: false, truncated: false });
    expect(s.webInterface.found).toBe(true);
    expect(s.databases).toEqual([{ engine: 'postgresql', where: 'prisma/schema.prisma' }]);
    expect(s.migrations).toEqual([
      { command: 'npx prisma migrate deploy', cwd: '', where: 'prisma/schema.prisma' },
    ]);
    expect(s.seedCommands.map((c) => c.command)).toEqual(['npx prisma db seed']);
    expect(s.dataSources).toEqual([{ kind: 'seed', path: 'prisma/seed.ts' }]);
  });

  it('reads a Django app in a subfolder', () => {
    const s = scan({
      'backend/manage.py': '',
      'backend/app/settings.py': "'ENGINE': 'django.db.backends.mysql'",
      'backend/shop/management/commands/seed_demo.py': '',
      'backend/shop/management/commands/send_mail.py': '',
      'backend/shop/tests/factories.py': '',
      'backend/shop/fixtures/users.json': '[]',
    });
    expect(s.webInterface.found).toBe(true);
    expect(s.databases).toEqual([{ engine: 'mysql', where: 'backend/app/settings.py' }]);
    expect(s.migrations).toEqual([
      { command: 'python manage.py migrate --noinput', cwd: 'backend', where: 'backend/manage.py' },
    ]);
    expect(s.seedCommands).toMatchObject([
      { command: 'python manage.py seed_demo', cwd: 'backend' },
    ]);
    expect(s.dataSources).toEqual([
      { kind: 'seed', path: 'backend/shop/management/commands/seed_demo.py' },
      { kind: 'factory', path: 'backend/shop/tests/factories.py' },
      { kind: 'fixture', path: 'backend/shop/fixtures/' },
    ]);
  });

  it('reads a Rails app', () => {
    const files = {
      Gemfile: "gem 'rails'\ngem 'pg'",
      'config/routes.rb': '',
      'config/application.rb': '',
      'db/seeds.rb': '',
      'spec/factories/users.rb': '',
    };
    const s = scan(files);
    expect(s.webInterface.found).toBe(true);
    expect(s.databases).toEqual([{ engine: 'postgresql', where: 'Gemfile' }]);
    expect(s.migrations).toMatchObject([{ command: 'bin/rails db:prepare', cwd: '' }]);
    expect(s.seedCommands).toMatchObject([{ command: 'bin/rails db:seed', cwd: '' }]);
    expect(s.dataSources).toContainEqual({ kind: 'factory', path: 'spec/factories/' });
    // An API without pages is a question, not a yes.
    const api = scan({ ...files, 'config/application.rb': 'config.api_only = true' });
    expect(api.webInterface.found).toBeNull();
  });

  it('finds the dump a compose project restores', () => {
    const s = scan({
      'docker-compose.yml': 'services:\n  db:\n    image: postgis/postgis:16\n',
      'scripts/load.sh': 'pg_restore -d app /tmp/prod.dump',
      'scripts/other.sh': 'echo hi',
      'web/index.html': '',
    });
    expect(s.databases).toEqual([{ engine: 'postgresql', where: 'docker-compose.yml' }]);
    expect(s.dumps).toEqual(['scripts/load.sh']);
    expect(s.webInterface.found).toBe(true);
  });

  it('gives the folder of each command in a monorepo', () => {
    const s = scan({
      'package.json': { workspaces: ['apps/*'] },
      'apps/web/package.json': { dependencies: { 'react-dom': '19' } },
      'apps/api/package.json': {
        dependencies: { express: '5', pg: '8' },
        scripts: { migrate: 'x', 'migrate:down': 'x', seed: 'y' },
      },
      '.agent-hub/features.yaml': 'version: 1',
    });
    expect(s.migrations).toEqual([
      { command: 'npm run migrate', cwd: 'apps/api', where: 'apps/api/package.json' },
    ]);
    expect(s.seedCommands).toMatchObject([{ command: 'npm run seed', cwd: 'apps/api' }]);
    expect(s.webInterface.signals).toEqual([
      'react-dom in apps/web/package.json',
      'express in apps/api/package.json',
    ]);
    expect(s.featureMap).toBe(true);
  });

  it('says a library has no web interface, also one of components', () => {
    expect(scan({ 'package.json': { main: 'index.js' }, 'index.js': '' }).webInterface).toEqual({
      found: false,
      signals: [],
    });
    expect(
      scan({
        'package.json': { devDependencies: { 'react-dom': '19', vite: '7' } },
        'src/Button.tsx': '',
        'examples/index.html': '',
      }).webInterface.found,
    ).toBe(false);
  });

  it('leaves an empty or missing repository open', () => {
    const none = { empty: true, webInterface: { found: null, signals: [] }, databases: [] };
    expect(scan({ 'README.md': '# Soon' })).toMatchObject(none);
    expect(scanQaSetupRepo('/no/such/folder')).toMatchObject(none);
  });

  it('survives files that are not what their name says', () => {
    const s = scan({
      'package.json': 'not json',
      'apps/a/package.json': '[]',
      'apps/b/package.json': { scripts: { seed: 5 }, dependencies: null },
    });
    expect(s.seedCommands).toEqual([]);
  });
});
