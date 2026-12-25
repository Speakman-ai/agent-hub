/**
 * The committed files that configure a project's QA environment, by content:
 * its compose files with what they refer to, and what its seed commands name.
 * The project's config only holds their paths and commands, so a changed
 * database setting or seed script would otherwise go unnoticed.
 *
 * Everything these refer to counts, a folder as a whole, unless it is known to
 * be the app's own source. So a reference in a form nobody thought of makes a
 * result out of date too often, not too rarely. App source is:
 *   - the repo root, and the build context of an image;
 *   - a folder mounted where a service runs its code (`isAppSource`);
 *   - what a build or start command names, other than compose and env files;
 *   - a folder a seed command only works in, when it names a file there.
 *
 * A command is not parsed as a shell would. Every word of it is tried as a path,
 * a module and a script name, in every folder it may work in, whatever program
 * it is given to. Knowing a program (`SEED_TOOLS`) only ever adds the places it
 * looks in without being told; nothing is skipped because one is not known.
 *
 * What a seed program imports is not followed, and a seed that names nothing in
 * the repo cannot be tracked without counting every commit.
 */
import path from 'path';
import { parse } from 'yaml';
import type { PreviewConfig } from '../deploy/deploy-preview-config.js';
import { worktreeGitRunner, type GitRunner } from './base-drift.js';
import type { QaSetupCommit } from './qa-setup.js';

const MAX_DEPTH = 3;
const DEFAULT_COMPOSE_FILES = ['compose', 'docker-compose'].flatMap((name) =>
  ['', '.override'].flatMap((o) => [`${name}${o}.yaml`, `${name}${o}.yml`]),
);
const CONFIG_FILE_RE = /\.ya?ml$|(^|\/)\.env[^/]*$|\.env$/;
const COMPOSE_COMMAND_RE = /docker[ -]compose/;
const INIT_DIR = 'docker-entrypoint-initdb.d';
/** Data that is mounted into the app's own folder. */
const DATA_NAME_RE = /seed|fixture|init|migrat|sql|dump|snapshot|data|db/i;
/** Where tools that are not told a path keep the data they load, and their settings. */
const SEED_TOOLS: Array<[RegExp, string[]]> = [
  [/\bmake\b/, ['Makefile', 'makefile', 'GNUmakefile']],
  [/\bjust\b/, ['justfile', 'Justfile']],
  [/\btask\b/, ['Taskfile.yml', 'Taskfile.yaml']],
  [/\b(?:rails|rake)\b/, ['db/seeds.rb', 'db/seeds', 'db/schema.rb']],
  [/\bprisma\b/, ['prisma', 'prisma.config.ts', 'prisma.config.js', 'prisma.config.mjs']],
  [/\bknex\b/, ['seeds', 'migrations', 'knexfile.js', 'knexfile.ts', 'knexfile.mjs']],
  [/\bsequelize\b/, ['seeders', 'migrations', '.sequelizerc']],
  [/\bdrizzle\b|drizzle-kit/, ['drizzle', 'drizzle.config.ts', 'drizzle.config.js']],
  [/\bartisan\b/, ['database/seeders', 'database/seeds', 'database/factories']],
];
const TOOL_CONFIG_RE = /^(prisma\.config|knexfile|drizzle\.config)\.\w+$|^\.sequelizerc$/;
/** Files that give names to commands, and where in them. */
const MANIFESTS: Array<[string, string]> = [
  ['package.json', 'scripts'],
  ['composer.json', 'scripts'],
  ['deno.json', 'tasks'],
];

const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v == null ? [] : [v]);
const strings = (v: unknown): string[] => list(v).filter((x): x is string => typeof x === 'string');

/** `${VAR:-default}` as its default, since QA sets no such variables. */
const withDefaults = (text: string): string =>
  text.replace(/\$\{\w+:?-([^{}]*)\}/g, '$1').replace(/\$(?:PWD\b|\{PWD\}|\(pwd\))/g, '.');

/**
 * Repo-relative, '' for the repo itself. Null for a path outside the repo and
 * for one with a variable.
 */
function repoPath(dir: string, written: string): string | null {
  const file = withDefaults(written);
  if (!file || file.includes('$') || path.posix.isAbsolute(file)) return null;
  const at = path.posix.normalize(path.posix.join(dir, file)).replace(/\/+$/, '');
  if (at === '.') return '';
  return at === '..' || at.startsWith('../') ? null : at;
}

interface ComposeService {
  build: { context: string; dockerfile: string } | null;
  workingDir: string | null;
  /** Bind mounts. */
  mounts: Array<{ source: string; target: string }>;
}

interface ComposeRefs {
  /** Compose files, which can refer to more. `dir` is what theirs are relative to. */
  compose: Array<{ file: string; dir: string | null }>;
  /** Files and folders that count as they are. */
  paths: string[];
  services: ComposeService[];
}

/** A `volumes` entry in either syntax. Null for a volume that is not a bind mount. */
function bindMount(raw: unknown): { source: string; target: string } | null {
  if (typeof raw === 'string') {
    const [source = '', target = ''] = withDefaults(raw).split(':');
    // Without a leading dot it names a volume.
    return target && source.startsWith('.') ? { source, target } : null;
  }
  const { type, source, target } = record(raw);
  return typeof source === 'string' && (type === 'bind' || source.startsWith('.'))
    ? { source, target: typeof target === 'string' ? target : '' }
    : null;
}

/** What a compose file refers to, as written. */
export function composeReferences(text: string): ComposeRefs {
  // `<<` merges are how services share settings.
  const doc = record(parse(text, { merge: true }));
  const refs: ComposeRefs = { compose: [], paths: ['.env'], services: [] };
  for (const raw of list(doc.include)) {
    const inc = typeof raw === 'string' ? { path: raw } : record(raw);
    const dir = strings(inc.project_directory)[0] ?? null;
    refs.compose.push(...strings(inc.path).map((file) => ({ file, dir })));
    refs.paths.push(...strings(inc.env_file));
  }
  for (const section of [doc.configs, doc.secrets]) {
    for (const entry of Object.values(record(section))) {
      refs.paths.push(...strings(record(entry).file));
    }
  }
  for (const volume of Object.values(record(doc.volumes))) {
    // A named volume can be a bind mount as well.
    refs.paths.push(...strings(record(record(volume).driver_opts).device));
  }
  for (const raw of Object.values(record(doc.services))) {
    const service = record(raw);
    refs.compose.push(
      ...strings(record(service.extends).file).map((file) => ({ file, dir: null })),
    );
    for (const entry of [...list(service.env_file), ...list(service.label_file)]) {
      refs.paths.push(...strings(typeof entry === 'string' ? entry : record(entry).path));
    }
    const build = typeof service.build === 'string' ? { context: service.build } : service.build;
    const context = strings(record(build).context)[0] ?? '.';
    refs.services.push({
      build: build
        ? { context, dockerfile: strings(record(build).dockerfile)[0] ?? 'Dockerfile' }
        : null,
      workingDir: strings(service.working_dir)[0] ?? null,
      mounts: list(service.volumes).flatMap((v) => bindMount(v) ?? []),
    });
  }
  return refs;
}

/** What a Dockerfile says about where code runs and which files initialize a database. */
export function dockerfileFacts(text: string): { workDirs: string[]; initSources: string[] } {
  const workDirs: string[] = [];
  const initSources: string[] = [];
  for (const line of text.replace(/\\\r?\n/g, ' ').split('\n')) {
    const [, instruction = '', rest = ''] = line.match(/^\s*(\w+)\s+(.*)$/) ?? [];
    if (/^workdir$/i.test(instruction)) workDirs.push(rest.trim());
    if (/^(copy|add)$/i.test(instruction) && rest.includes(INIT_DIR) && !/--from=/.test(rest)) {
      initSources.push(...words(rest.replace(/[[\],]/g, ' ')).slice(0, -1));
    }
  }
  return { workDirs, initSources };
}

/** `init/*.sql` as `init`, the folder it picks from. */
const beforeWildcard = (source: string): string => {
  const at = source.search(/[*?]/);
  return at < 0 ? source : source.slice(0, at).replace(/[^/]*$/, '') || '.';
};

/**
 * Whether a mounted folder is the code a service runs: it is mounted at, in or
 * around the folder the service works in, and is not named like data.
 */
function isAppSource(
  mount: { source: string; target: string },
  workDirs: readonly string[],
): boolean {
  const { target } = mount;
  if (target.includes(INIT_DIR)) return false;
  const inside = (a: string, b: string) => a === b || a.startsWith(`${b.replace(/\/+$/, '')}/`);
  const at = workDirs.find((dir) => inside(target, dir) || inside(dir, target));
  if (!at) return false;
  return (
    target === at || inside(at, target) || !DATA_NAME_RE.test(path.posix.basename(mount.source))
  );
}

/** Words of a shell command. */
const words = (command: string): string[] =>
  withDefaults(command)
    .split(/[\s;&|()<>"'`=,[\]{}]+/)
    // `-fdump.sql` names a file, `--file` does not.
    .map((w) => (w.startsWith('--') ? '' : w.replace(/^-\w?/, '')))
    .filter(Boolean);

/** The files a wildcard picks. */
function matching(files: readonly string[], pattern: string): string[] {
  const re = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*+/g, (stars) => (stars.length > 1 ? '.*' : '[^/]*'))
    .replace(/\?/g, '[^/]');
  return files.filter((f) => new RegExp(`^${re}$`).test(f));
}

interface NamedPath {
  path: string;
  /** Written as a path, so a folder there is meant and not a verb or a service. */
  explicit: boolean;
}

/**
 * What a word can mean as a path. The start of `$DIR/seed.sql`, of
 * `$(dirname "$0")/seed.sql` and of a container's `/app/seed.sql` is unknown, so
 * every ending of those is tried.
 */
export function namedPaths(word: string): NamedPath[] {
  const out: NamedPath[] = [];
  for (const part of new Set([word, ...word.split(':')])) {
    const text = part.replace(/^@/, '').replace(/^\$\{?\w+\}?(?=\/)/, '$');
    const unknownStart = /^\$?\//.test(text);
    const segments = text.replace(/^\$?\//, '').split('/');
    const glob = segments.findIndex((x) => /[*?]/.test(x));
    // `seeds/*.sql` is about the folder.
    const kept = glob < 0 ? segments : segments.slice(0, glob);
    const tail = glob < 0 ? '' : '/';
    for (let i = 0; i < (unknownStart ? kept.length : 1); i++) {
      const path = kept.slice(i).join('/') || (glob >= 0 ? '.' : '');
      const explicit = !!tail || path.includes('/') || text.startsWith('$');
      if (path) out.push({ path, explicit });
    }
  }
  return out;
}

/**
 * The folders a command may work in: where it starts, the repo, and every one it
 * changes to or names with a tool's option. Which part of it runs where is not
 * worked out, so a path is tried in all of them.
 */
export function commandFolders(dir: string, run: string): string[] {
  const start = repoPath('', dir || '.') ?? '';
  const folders = new Set([start, '']);
  let current = start;
  for (const m of withDefaults(run).matchAll(
    /(?:\b(?:cd|pushd)|--prefix|--cwd|--dir|--directory|(?<=\s)-C)[\s=]+["']?([^\s"';&|)]+)/g,
  )) {
    current = repoPath(current, m[1]!) ?? current;
    folders.add(current);
    // Also from the start, for a `cd` that follows one in a subshell.
    folders.add(repoPath(start, m[1]!) ?? start);
  }
  // `cd "$(dirname "$0")/.."` in a script, whose own folder is `start`.
  for (const m of run.matchAll(/dirname\s[^)]*\)+["']?\/([\w./-]+)/g)) {
    const at = repoPath(start, m[1]!);
    if (at !== null && /^[./]+$/.test(m[1]!)) folders.add(at);
  }
  return [...folders];
}

/** `python -m pkg.seed` names pkg/seed.py. */
const modulePaths = (word: string): string[] =>
  /^\w+(\.\w+)*$/.test(word)
    ? [`${word.replaceAll('.', '/')}.py`, `${word.replaceAll('.', '/')}/__main__.py`]
    : [];

interface Command {
  run: string;
  /** Loads data, so everything it names counts. */
  seed: boolean;
  /** The text of a script or settings file, not a command of its own. */
  script?: boolean;
}

/**
 * `[path or script, object id or text]` for everything that counts at the
 * commit, sorted. Rejects when the commit cannot be read.
 */
export async function readQaSetupFiles(
  commit: QaSetupCommit,
  config: { preview: PreviewConfig } | { devServer: unknown },
  git: GitRunner = worktreeGitRunner(commit.repoPath),
): Promise<Array<[string, string]>> {
  const { headSha } = commit;
  const show = (file: string) => git(['show', `${headSha}:${file}`]);
  const found = new Map<string, string>();

  /**
   * Record the paths that exist at the commit, folders only with `folders`.
   * Returns the ones that are files, also when they were known already.
   */
  const lookUp = async (
    paths: readonly (string | null)[],
    { folders }: { folders: boolean },
  ): Promise<string[]> => {
    const wanted = new Set(paths.filter((p): p is string => !!p));
    if (wanted.size === 0) return [];
    const out = await git([
      '--literal-pathspecs',
      'ls-tree',
      '-z',
      '--full-tree',
      headSha,
      '--',
      ...wanted,
    ]);
    const entries = new Map(
      out
        .split('\0')
        .filter(Boolean)
        .map((line) => {
          const [meta = '', file = ''] = line.split('\t');
          const [, type = '', id = ''] = meta.split(' ');
          return [file, { type, id }] as const;
        }),
    );
    // Asked for a folder and a file in it, git lists the folder's content only.
    for (const p of wanted) {
      if (entries.has(p) || ![...entries.keys()].some((f) => f.startsWith(`${p}/`))) continue;
      const id = (await git(['rev-parse', `${headSha}:${p}`])).trim();
      entries.set(p, { type: 'tree', id });
    }
    const files: string[] = [];
    for (const [file, { type, id }] of entries) {
      if (!wanted.has(file) || (type === 'tree' && !folders)) continue;
      found.set(file, id);
      if (type === 'blob') files.push(file);
    }
    return files;
  };

  let listing: Promise<string[]> | null = null;
  const allFiles = (): Promise<string[]> =>
    (listing ??= git(['ls-tree', '-r', '-z', '--name-only', '--full-tree', headSha]).then((out) =>
      out.split('\0').filter(Boolean),
    ));
  /** Folders of every manifest in the repo, for commands that pick a workspace. */
  const manifestFolders = async (): Promise<string[]> => {
    const names = new Set(MANIFESTS.map(([file]) => file));
    return [
      ...new Set(
        (await allFiles())
          .filter((f) => names.has(path.posix.basename(f)) && !f.includes('node_modules/'))
          .map((f) => repoPath('', path.posix.dirname(f)) ?? ''),
      ),
    ];
  };

  const composeSeen = new Set<string>();
  /** `base` is what paths in the files are relative to, when not their own folder. */
  const readCompose = async (
    paths: readonly (string | null)[],
    base: string | null = null,
  ): Promise<void> => {
    for (const file of await lookUp(paths, { folders: false })) {
      const dir = base ?? path.posix.dirname(file);
      if (composeSeen.has(`${dir}:${file}`)) continue;
      composeSeen.add(`${dir}:${file}`);
      let refs: ComposeRefs;
      try {
        refs = composeReferences(await show(file));
      } catch {
        // Not YAML, such as an env file: its own content still counts.
        continue;
      }
      await lookUp(
        refs.paths.map((p) => repoPath(dir, p)),
        { folders: true },
      );
      for (const service of refs.services) await readService(dir, service);
      for (const inc of refs.compose) {
        await readCompose([repoPath(dir, inc.file)], inc.dir && repoPath(dir, inc.dir));
      }
    }
  };

  const readService = async (dir: string, service: ComposeService): Promise<void> => {
    const workDirs = service.workingDir ? [service.workingDir] : [];
    const context = service.build && repoPath(dir, service.build.context);
    if (service.build && context !== null) {
      const [dockerfile] = await lookUp([repoPath(context, service.build.dockerfile)], {
        folders: false,
      });
      if (dockerfile) {
        const facts = dockerfileFacts(await show(dockerfile));
        workDirs.push(...facts.workDirs);
        for (const source of facts.initSources) {
          const at = repoPath(context, beforeWildcard(source));
          // The folder is the repo itself, which would make every commit count.
          const picked = at === '' ? repoPath(context, source) : null;
          await lookUp(picked ? matching(await allFiles(), picked) : [at], { folders: true });
        }
      }
    }
    for (const mount of service.mounts) {
      const source = repoPath(dir, mount.source);
      const isContext = source !== null && source === context && !mount.target.includes(INIT_DIR);
      await lookUp([source], { folders: !isContext && !isAppSource(mount, workDirs) });
    }
  };

  const readCommand = async (dir: string, command: Command, depth = 0): Promise<void> => {
    const { run, seed, script = false } = command;
    const folders = commandFolders(dir, run);
    const said = words(run);
    const inFolders = (names: readonly string[]) =>
      folders.flatMap((f) => names.map((name) => repoPath(f, name)));

    const envFiles = [...run.matchAll(/--env-file[\s=]+["']?([^\s"';&|)]+)/g)].map((m) => m[1]!);
    await lookUp(inFolders(envFiles), { folders: false });
    const composeFiles = said.filter((w) => CONFIG_FILE_RE.test(w));
    await readCompose(inFolders(composeFiles));
    if (COMPOSE_COMMAND_RE.test(run)) {
      // With several files, all paths are relative to the first one's folder.
      const first = composeFiles.find((w) => /\.ya?ml$/.test(w));
      for (const f of first ? folders : []) {
        const at = repoPath(f, first!);
        if (at) await readCompose(inFolders(composeFiles), path.posix.dirname(at));
      }
      await readCompose(inFolders(DEFAULT_COMPOSE_FILES));
    }
    if (seed) await readSeedNames();
    if (depth < MAX_DEPTH) {
      const matched = await followScripts(folders);
      // `npm run seed -w api`, `turbo seed`: the script is in some workspace.
      const picks = /\s(?:-w|-r|--workspaces?|--filter|-F|--recursive|--scope)\b/.test(run);
      if (!script && (picks || !matched)) {
        await followScripts((await manifestFolders()).filter((f) => !folders.includes(f)));
      }
    }
    if (seed && !script) await standInForUnnamed();

    /** The commands behind `npm run seed` and the like. The rest of the manifest is not setup. */
    async function followScripts(where: readonly string[]): Promise<boolean> {
      let matched = false;
      const names = new Set(said.flatMap((w) => [`pre${w}`, w, `post${w}`]));
      for (const folder of where) {
        for (const [name, key] of MANIFESTS) {
          const manifest = path.posix.join(folder, name);
          const text = await show(manifest).catch(() => '');
          let json: Record<string, unknown>;
          try {
            json = record(JSON.parse(text));
          } catch {
            continue;
          }
          const follow = async (label: string, value: unknown) => {
            const body = strings(record(value).command ?? value).join(' && ');
            if (!body) return;
            matched = true;
            if (seed || COMPOSE_COMMAND_RE.test(body)) found.set(`${manifest}#${label}`, body);
            await readCommand(folder, { run: body, seed, script }, depth + 1);
          };
          const scripts = record(json[key]);
          for (const n of names) if (Object.hasOwn(scripts, n)) await follow(n, scripts[n]);
          if (seed && /\bprisma\b/.test(run)) {
            // `prisma db seed` and `migrate reset` run `seed`, on the schema at `schema`.
            const prisma = record(json.prisma);
            await follow('prisma.seed', prisma.seed);
            await follow('prisma.schema', prisma.schema);
          }
        }
      }
      return matched;
    }

    async function readSeedNames(): Promise<void> {
      const tools = SEED_TOOLS.flatMap(([re, names]) => (re.test(run) ? names : []));
      const paths = said.flatMap(namedPaths);
      const explicit = inFolders(paths.filter((p) => p.explicit).map((p) => p.path));
      // A folder the command changes to is where it works, not what it loads.
      const worksIn = new Set(folders);
      const globbed = inFolders(
        said.filter((w) => /[*?]/.test(w)).flatMap((w) => namedPaths(w).map((p) => p.path)),
      );
      const files = [
        ...(await lookUp(inFolders(tools), { folders: true })),
        ...(await lookUp(inFolders([...paths.map((p) => p.path), ...said.flatMap(modulePaths)]), {
          folders: false,
        })),
      ];
      await lookUp(
        explicit.filter((p) => p !== null && !worksIn.has(p)),
        { folders: true },
      );
      await lookUp(globbed, { folders: true });
      if (depth >= MAX_DEPTH) return;
      for (const file of new Set(files)) {
        const base = path.posix.basename(file);
        const own = repoPath('', path.posix.dirname(file)) ?? '';
        if (TOOL_CONFIG_RE.test(base)) {
          // Settings in code: the commands and folders in them are its strings.
          const text = [...(await show(file)).matchAll(/(["'`])((?:(?!\1).)*)\1/g)]
            .map((m) => m[2])
            .join(' ; ');
          await readCommand(own, { run: text, seed, script: true }, depth + 1);
          continue;
        }
        const isMake = /^(gnu)?makefile$|^justfile$/i.test(base);
        const isShell = /\.(sh|bash)$/.test(base);
        if (!isMake && !isShell && base.includes('.')) continue;
        const text = await show(file);
        if (!isMake && !isShell && !/^#!.*sh\b/.test(text)) continue;
        // Shell scripts run where the command does, or change to their own folder.
        for (const from of new Set([...folders, own])) {
          await readCommand(from, { run: text, seed, script: true }, depth + 1);
        }
      }
    }

    /**
     * A seed that names no file where it works, such as
     * `cd backend && python -m app.seed`: the folder stands for it. Never the
     * whole repo, or every commit would count.
     */
    async function standInForUnnamed(): Promise<void> {
      const own = folders.filter(Boolean);
      const isIn = (file: string, folder: string) =>
        !file.includes('#') && (file === folder || file.startsWith(`${folder}/`));
      const known = [...found.keys()];
      if (own.length > 0) {
        if (!own.some((folder) => known.some((file) => isIn(file, folder)))) {
          await lookUp(own, { folders: true });
        }
      } else if (!said.some((w) => known.some((f) => f === repoPath('', w)))) {
        await lookUp(inFolders(said), { folders: true });
      }
    }
  };

  // Fails for an unknown commit, instead of reading as a project without files.
  await git(['cat-file', '-e', `${headSha}^{commit}`]);
  if ('preview' in config) {
    await readCompose([repoPath('', config.preview.compose)]);
    for (const step of config.preview.steps) await readCommand('', { run: step.run, seed: true });
  } else {
    const dev = record(config.devServer);
    const dir = strings(dev.cwd)[0] ?? '';
    const composeFile = strings(record(dev.env).COMPOSE_FILE)[0];
    if (composeFile) {
      const files = composeFile.split(':').map((f) => repoPath(dir, f));
      await readCompose(files, files[0] ? path.posix.dirname(files[0]) : null);
    }
    for (const [key, seed] of [
      ['seedCommand', true],
      ['buildCommand', false],
      ['startCommand', false],
    ] as const) {
      for (const run of strings(dev[key])) await readCommand(dir, { run, seed });
    }
  }
  return [...found].sort(([a], [b]) => (a < b ? -1 : 1));
}
