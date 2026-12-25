/**
 * What the repository says about testing the app: its web interface, database,
 * migrations, and how it creates records today. The guided QA setup session
 * starts from this, so its agent asks no question the repository answers.
 *
 * It reads file names and a few small, well-known files, and never throws. The
 * findings are hints with the file they come from, not decisions.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'fs';
import path from 'path';
import { FEATURE_MAP_RELATIVE_PATH } from './feature-map.js';

export interface QaSetupCommand {
  command: string;
  /** Folder to run it in, relative to the repository. '' is the root. */
  cwd: string;
  /** The file that says so. */
  where: string;
}

export interface QaSetupDataSource {
  /** `seed` fills a database, `factory` builds records in code, `fixture` is records in files. */
  kind: 'seed' | 'factory' | 'fixture';
  /** A file, or a folder of them. */
  path: string;
}

export interface QaSetupScan {
  /** No code yet, only things like a README. */
  empty: boolean;
  webInterface: {
    /** Null when the files do not settle it, such as an HTTP server without pages. */
    found: boolean | null;
    signals: string[];
  };
  databases: Array<{ engine: string; where: string }>;
  migrations: QaSetupCommand[];
  /** Commands that load data, by their name. */
  seedCommands: QaSetupCommand[];
  dataSources: QaSetupDataSource[];
  /** Files that hold a database dump, or restore one. */
  dumps: string[];
  featureMap: boolean;
  /** The repository is larger than what was read. */
  truncated: boolean;
}

const MAX_FILES = 20_000;
const MAX_DEPTH = 8;
const MAX_READ_BYTES = 300_000;
const MAX_LISTED = 12;

const SKIPPED_DIRS = new Set(
  `node_modules vendor bower_components dist build out target coverage venv env site-packages
   __pycache__ tmp log logs Pods DerivedData`.split(/\s+/),
);

function listFiles(root: string): { files: string[]; truncated: boolean } {
  const files: string[] = [];
  let truncated = false;
  let level = [''];
  for (let depth = 0; level.length > 0; depth++) {
    if (depth > MAX_DEPTH) return { files, truncated: true };
    const next: string[] = [];
    for (const dir of level) {
      let entries;
      try {
        entries = readdirSync(path.join(root, dir), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const rel = dir ? `${dir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          const hidden = entry.name.startsWith('.') && entry.name !== '.agent-hub';
          if (!hidden && !SKIPPED_DIRS.has(entry.name)) next.push(rel);
        } else if (entry.isFile()) {
          if (files.length >= MAX_FILES) return { files, truncated: true };
          files.push(rel);
        }
      }
    }
    level = next;
  }
  return { files, truncated };
}

const dirOf = (file: string) => (file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '');
const nameOf = (file: string) => file.slice(file.lastIndexOf('/') + 1);

interface PackageJson {
  scripts?: Record<string, unknown>;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
  prisma?: { seed?: unknown };
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** Node frameworks that serve pages, wherever they are listed. */
const PAGE_PACKAGES = [
  'next',
  'nuxt',
  'astro',
  'gatsby',
  '@remix-run/react',
  '@sveltejs/kit',
  '@angular/core',
  'react-scripts',
];
/** A component library lists these too, but only for development. */
const PAGE_DEPENDENCIES = ['react-dom', 'vue', 'svelte', 'solid-js', 'preact'];
const SERVER_PACKAGES = ['express', 'fastify', 'koa', 'hono', '@nestjs/core', '@hapi/hapi'];

const NODE_ENGINES: Array<[RegExp, string]> = [
  [/^(pg|postgres|pg-promise|@neondatabase\/serverless)$/, 'postgresql'],
  [/^(mysql|mysql2|mariadb)$/, 'mysql'],
  [/^(mongodb|mongoose)$/, 'mongodb'],
  [/^(sqlite3|better-sqlite3|@libsql\/client)$/, 'sqlite'],
  [/^(mssql|tedious)$/, 'sqlserver'],
];
/** In the text of a dependency file, a config file or a compose image. */
const TEXT_ENGINES: Array<[RegExp, string]> = [
  [/postg(res|is)|psycopg|pgvector|asyncpg|lib\/pq|jackc\/pgx|gem ['"]pg['"]/i, 'postgresql'],
  [/mysql|mariadb/i, 'mysql'],
  [/mongo/i, 'mongodb'],
  [/sqlite/i, 'sqlite'],
  [/mssql|sqlserver|sql_server/i, 'sqlserver'],
];

const MANIFEST =
  /^(package\.json|pyproject\.toml|setup\.(py|cfg)|requirements[\w.-]*\.txt|Pipfile|Gemfile|.+\.gemspec|go\.mod|composer\.json|Cargo\.toml|pom\.xml|build\.gradle(\.kts)?|.+\.csproj|mix\.exs)$/;
const CODE =
  /\.(m?[jt]sx?|cjs|py|rb|go|rs|java|kt|php|cs|ex|exs|swift|vue|svelte|scala|clj|dart|c|cc|cpp)$/;
const COMPOSE = /^(docker-)?compose[\w.-]*\.ya?ml$/;
const TEMPLATE = /\.(erb|haml|slim|blade\.php|jinja2?|twig|cshtml|razor|ejs|hbs|pug|heex|templ)$/;
const NOT_THE_APP =
  /(^|\/)(tests?|__tests__|spec|specs|e2e|examples?|docs?|fixtures|storybook|\.agent-hub)\//;
const RESTORES =
  /\bpg_restore\b|\bmongorestore\b|\bpsql\b[^\n|]*(\s-f\s|<)|\bmysql\b[^\n|]*<|\|\s*(psql|mysql)\b|docker-entrypoint-initdb\.d/;

export function scanQaSetupRepo(root: string): QaSetupScan {
  const { files, truncated } = listFiles(root);
  const cache = new Map<string, string>();
  const read = (file: string): string => {
    let text = cache.get(file);
    if (text === undefined) {
      try {
        const full = path.join(root, file);
        text = statSync(full).size > MAX_READ_BYTES ? '' : readFileSync(full, 'utf8');
      } catch {
        text = '';
      }
      cache.set(file, text);
    }
    return text;
  };
  const named = (pattern: RegExp) => files.filter((f) => pattern.test(nameOf(f)));

  const pages = new Set<string>();
  const servers = new Set<string>();
  const databases = new Map<string, string>();
  const migrations: QaSetupCommand[] = [];
  const seedCommands: QaSetupCommand[] = [];
  const dumps = new Set<string>();
  const engine = (name: string, where: string) => {
    if (!databases.has(name)) databases.set(name, where);
  };
  const enginesIn = (text: string, where: string) => {
    for (const [pattern, name] of TEXT_ENGINES) if (pattern.test(text)) engine(name, where);
  };
  const command = (list: QaSetupCommand[], cmd: string, file: string, cwd = dirOf(file)) => {
    if (!list.some((c) => c.command === cmd && c.cwd === cwd)) {
      list.push({ command: cmd, cwd, where: file });
    }
  };

  // What the project's own configuration names comes before what its packages could do.
  for (const file of named(/\.prisma$/)) {
    const provider = /datasource[^{]*\{[^}]*provider\s*=\s*"(\w+)"/.exec(read(file))?.[1];
    if (!provider) continue;
    engine(provider === 'postgres' ? 'postgresql' : provider, file);
    const cwd = dirOf(file).replace(/(^|\/)prisma(\/.*)?$/, '');
    const migrated = files.some((f) => f.startsWith(`${dirOf(file)}/migrations/`));
    command(migrations, migrated ? 'npx prisma migrate deploy' : 'npx prisma db push', file, cwd);
  }
  for (const file of files.filter((f) => /(^|\/)settings(\/\w+)?\.py$/.test(f))) {
    for (const [, backend] of read(file).matchAll(/django[\w.]*\.db\.backends\.(\w+)/g)) {
      enginesIn(backend!, file);
    }
  }
  for (const file of files.filter((f) => /(^|\/)config\/database\.(yml|php)$/.test(f))) {
    const chosen = /adapter:\s*(\S+)|'default'\s*=>\s*env\([^,]+,\s*'(\w+)'/.exec(read(file));
    if (chosen) enginesIn((chosen[1] ?? chosen[2])!, file);
  }
  for (const file of named(COMPOSE)) {
    for (const [, image] of read(file).matchAll(/^\s*image:\s*["']?(\S+)/gm)) {
      enginesIn(image!, file);
    }
  }

  for (const file of named(/^package\.json$/)) {
    let pkg: PackageJson;
    try {
      pkg = record(JSON.parse(read(file))) as PackageJson;
    } catch {
      continue;
    }
    const own = Object.keys(record(pkg.dependencies));
    const all = [...own, ...Object.keys(record(pkg.devDependencies))];
    if (!NOT_THE_APP.test(file)) {
      for (const dep of all) if (PAGE_PACKAGES.includes(dep)) pages.add(`${dep} in ${file}`);
      for (const dep of own) {
        if (PAGE_DEPENDENCIES.includes(dep)) pages.add(`${dep} in ${file}`);
        if (SERVER_PACKAGES.includes(dep)) servers.add(`${dep} in ${file}`);
      }
    }
    for (const dep of all) {
      for (const [pattern, name] of NODE_ENGINES) if (pattern.test(dep)) engine(name, file);
    }
    for (const [name, body] of Object.entries(record(pkg.scripts))) {
      if (typeof body !== 'string') continue;
      const run = `npm run ${name}`;
      if (
        /migrat/i.test(name) &&
        !/(create|make|generate|down|undo|revert|reset|new)/i.test(name)
      ) {
        command(migrations, run, file);
      }
      if (/seed|fixture|sample-?data|demo-?data/i.test(name)) command(seedCommands, run, file);
      if (RESTORES.test(body)) dumps.add(`${file} (script "${name}")`);
    }
    if (record(pkg.prisma).seed) command(seedCommands, 'npx prisma db seed', file);
  }
  for (const file of named(/^prisma\.config\.[cm]?[jt]s$/)) {
    if (/\bseed\s*:/.test(read(file))) command(seedCommands, 'npx prisma db seed', file);
  }
  for (const file of named(MANIFEST)) {
    if (nameOf(file) === 'package.json') continue;
    const text = read(file);
    enginesIn(text, file);
    if (NOT_THE_APP.test(file)) continue;
    const server = /\b(flask|fastapi|sinatra|gin-gonic|labstack\/echo|actix-web|axum)\b/i.exec(
      text,
    );
    if (server) servers.add(`${server[1]} in ${file}`);
    if (/\b(streamlit|gradio|dash)\b/i.test(text)) pages.add(`a Python web UI in ${file}`);
  }

  for (const file of named(/^manage\.py$/)) {
    pages.add(`Django (${file})`);
    command(migrations, 'python manage.py migrate --noinput', file);
  }
  for (const file of files.filter((f) => /(^|\/)management\/commands\/\w+\.py$/.test(f))) {
    const name = nameOf(file).replace(/\.py$/, '');
    if (!/seed|sample|demo|populate|fixture/i.test(name)) continue;
    const manage = named(/^manage\.py$/).find((m) => file.startsWith(dirOf(m)));
    command(seedCommands, `python manage.py ${name}`, file, manage ? dirOf(manage) : '');
  }
  for (const file of files.filter((f) => /(^|\/)config\/routes\.rb$/.test(f))) {
    const app = file.slice(0, -'config/routes.rb'.length);
    const apiOnly = /api_only\s*=\s*true/.test(read(`${app}config/application.rb`));
    (apiOnly ? servers : pages).add(`Rails (${file})`);
    command(migrations, 'bin/rails db:prepare', file, app.replace(/\/$/, ''));
  }
  for (const file of files.filter((f) => /(^|\/)db\/seeds\.rb$/.test(f))) {
    command(seedCommands, 'bin/rails db:seed', file, file.replace(/\/?db\/seeds\.rb$/, ''));
  }
  for (const file of named(/^artisan$/)) {
    pages.add(`Laravel (${file})`);
    command(migrations, 'php artisan migrate --force', file);
    const seeders = `${dirOf(file) ? `${dirOf(file)}/` : ''}database/seeders/`;
    if (files.some((f) => f.startsWith(seeders))) {
      command(seedCommands, 'php artisan db:seed --force', file);
    }
  }
  for (const file of named(/^alembic\.ini$/)) command(migrations, 'alembic upgrade head', file);
  for (const file of named(/^knexfile\.[cm]?[jt]s$/)) {
    command(migrations, 'npx knex migrate:latest', file);
  }
  for (const file of named(/^drizzle\.config\.[cm]?[jt]s$/)) {
    command(migrations, 'npx drizzle-kit migrate', file);
  }
  for (const file of named(/^\.sequelizerc$/)) {
    command(migrations, 'npx sequelize-cli db:migrate', file);
  }

  for (const file of files) {
    if (NOT_THE_APP.test(file)) continue;
    if (nameOf(file) === 'index.html') pages.add(file);
    else if (TEMPLATE.test(file) && !/mail/i.test(file)) pages.add(`templates in ${dirOf(file)}`);
    else if (/(^|\/)(templates|views)\/.*\.html$/.test(file) && !/mail/i.test(file)) {
      pages.add(`templates in ${dirOf(file)}`);
    }
  }
  for (const file of files) {
    if (
      /\.(dump|pgdump|sql\.gz|dump\.gz|bak)$|(^|\/)[\w-]*(dump|snapshot|backup)[\w-]*\.sql$/i.test(
        file,
      )
    ) {
      dumps.add(file);
    } else if (
      /\.sh$|(^|\/)(Makefile|Justfile|deploy\.yaml)$/.test(file) ||
      COMPOSE.test(nameOf(file))
    ) {
      if (RESTORES.test(read(file))) dumps.add(file);
    }
  }

  const hasCode = files.some((f) => CODE.test(f));
  const hasManifest = files.some((f) => MANIFEST.test(nameOf(f)));
  return {
    empty: !hasCode && !hasManifest && pages.size === 0,
    webInterface: {
      found: pages.size > 0 ? true : hasManifest && hasCode && servers.size === 0 ? false : null,
      signals: [...pages, ...servers].slice(0, MAX_LISTED),
    },
    databases: [...databases].map(([name, where]) => ({ engine: name, where })),
    migrations: migrations.slice(0, MAX_LISTED),
    seedCommands: seedCommands.slice(0, MAX_LISTED),
    dataSources: dataSourcesIn(files).slice(0, MAX_LISTED),
    dumps: [...dumps].slice(0, MAX_LISTED),
    featureMap: existsSync(path.join(root, FEATURE_MAP_RELATIVE_PATH)),
    truncated,
  };
}

function dataSourcesIn(files: string[]): QaSetupDataSource[] {
  const found = new Map<string, QaSetupDataSource>();
  for (const file of files) {
    const name = nameOf(file);
    const code = CODE.test(name);
    if (/\.(test|spec)\.\w+$/.test(name) || /(^|\/)migrations\//.test(file)) continue;
    let source: QaSetupDataSource | null = null;
    if (
      /(^|\/)(seeds?|seeders|seed-data)\//.test(file) &&
      (code || /\.(sql|json|ya?ml)$/.test(name))
    ) {
      source = {
        kind: 'seed',
        path: `${/^(.*?(^|\/)(seeds?|seeders|seed-data))\//.exec(file)![1]}/`,
      };
    } else if (/(^|[._-])seeds?([._-]|\b)/i.test(name) && (code || /\.(sql|sh)$/.test(name))) {
      source = { kind: 'seed', path: file };
    } else if (/(^|\/)factories\//.test(file) && code) {
      source = { kind: 'factory', path: `${/^(.*?(^|\/)factories)\//.exec(file)![1]}/` };
    } else if (/(^|[._-])factor(y|ies)\.\w+$/i.test(name) && code) {
      source = { kind: 'factory', path: file };
    } else if (/(^|\/)fixtures\/.*\.(json|ya?ml|sql|xml)$/.test(file)) {
      source = { kind: 'fixture', path: `${/^(.*?(^|\/)fixtures)\//.exec(file)![1]}/` };
    }
    if (source) found.set(source.path, source);
  }
  const order = { seed: 0, factory: 1, fixture: 2 };
  return [...found.values()].sort((a, b) => order[a.kind] - order[b.kind]);
}
