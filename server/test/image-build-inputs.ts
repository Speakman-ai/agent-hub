/**
 * Compares what a Docker image build needs from the repo with what its Dockerfile
 * copies, without building it. Each stage is replayed on a list of files: COPY
 * adds the files a clean checkout would provide, and every script or bundle a RUN,
 * CMD or ENTRYPOINT starts has to find its imports, its packages and the files it
 * reads next to itself in that list.
 *
 * Not seen: paths put together at run time, reads relative to the working
 * directory, and what other programs (go, apt, curl) need.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { build, type Plugin } from 'esbuild';
import { parse as parseYaml } from 'yaml';
import { ownLocationPaths } from './repo-path-reads.js';

const posix = path.posix;
const MODULE = /\.(ts|tsx|mts|js|jsx|mjs|cjs)$/;
const SCRIPT = /\.(ts|tsx|mts|js|mjs|cjs|sh)$/;
const TEST_FILE = /\.test\.|\.testkit\.|\.d\.ts$|(^|\/)(test|templates|default-skills)\//;

// ── Images the workflows build ──────────────────────────────────────────────

export interface WorkflowImage {
  /** Repo path of the Dockerfile. */
  dockerfile: string;
  /** Build context, `.` for the repo root. */
  context: string;
  /** `<workflow file>: <step name>`. */
  step: string;
}

interface WorkflowStep {
  name?: string;
  uses?: string;
  run?: string;
  'working-directory'?: string;
  with?: Record<string, unknown>;
}

const BUILD_TEXT = /\bdocker(-compose)?\s[^\n;|&]*\b(build|bake)\b/;

/** The image a command builds, `unreadable` when it builds one in a way not read here. */
function builtImage(
  words: string[],
  dir: string,
): { dockerfile: string; context: string } | 'unreadable' | null {
  const start = words.findIndex((w) => /(^|\/)docker(-compose)?$/.test(w));
  if (start < 0) {
    // A build inside a quoted word runs, unless the word is only printed.
    const printed = /^(echo|printf)$/.test(words[0]);
    const nested = words.filter((w) => BUILD_TEXT.test(w));
    return nested.some((w) => !printed || /\$\(|`/.test(w)) ? 'unreadable' : null;
  }
  const end = words.findIndex((w, i) => i > start && /^\d*[<>]/.test(w));
  const args = words.slice(start + 1, end < 0 ? undefined : end);
  if (/-compose$/.test(words[start]) || args[0] === 'compose' || args[0]?.startsWith('-')) {
    return args.some((w) => /^(build|bake|--build)$/.test(w)) ? 'unreadable' : null;
  }
  const command = /^(buildx|image|builder)$/.test(args[0] ?? '') ? args[1] : args[0];
  if (command === 'bake') return 'unreadable';
  if (command !== 'build') return null;
  const context = args.at(-1)!;
  const flag = args.findIndex((w) => /^(-f|--file)(=|$)/.test(w));
  const named = flag < 0 ? undefined : (args[flag].split('=')[1] ?? args[flag + 1]);
  const dockerfile = named ?? posix.join(context, 'Dockerfile');
  if (/[$`]|^-/.test(context) || /[$`]|^-/.test(dockerfile) || dir.includes('$')) {
    return 'unreadable';
  }
  return { dockerfile: posix.join(dir, dockerfile), context: posix.join(dir, context) };
}

/** `script` and the repo's shell scripts it calls, directly or through each other. */
function withCalledScripts(root: string, files: string[], script: string, dir: string): string[] {
  const shells = files.filter((f) => f.endsWith('.sh'));
  const called = new Set<string>();
  const texts = [script];
  for (const text of texts) {
    for (const file of shells) {
      const names = [file, posix.relative(dir, file)];
      if (called.has(file) || !names.some((name) => withoutComments(text).includes(name))) continue;
      called.add(file);
      texts.push(readFileSync(path.join(root, file), 'utf8'));
    }
  }
  return texts;
}

interface RunDefaults {
  defaults?: { run?: { 'working-directory'?: string } };
}

/** Every image built by a step of a workflow in `.github/workflows`. */
export function workflowImages(root: string, files = repoFiles(root)): WorkflowImage[] {
  const images: WorkflowImage[] = [];
  for (const file of files.filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f))) {
    const workflow = parseYaml(readFileSync(path.join(root, file), 'utf8')) as RunDefaults & {
      jobs?: Record<string, RunDefaults & { steps?: WorkflowStep[] }>;
    };
    const steps = Object.values(workflow?.jobs ?? {}).flatMap((job) =>
      (job.steps ?? []).map((step) => ({
        step,
        dir:
          step['working-directory'] ??
          job.defaults?.run?.['working-directory'] ??
          workflow.defaults?.run?.['working-directory'] ??
          '.',
      })),
    );
    for (const { step, dir } of steps) {
      const at = `${posix.basename(file)}: ${step.name ?? step.uses ?? 'unnamed step'}`;
      if (/^docker\/bake-action@/.test(step.uses ?? '')) {
        throw new Error(`${at} builds images with bake, which this check cannot read`);
      }
      if (/^docker\/build-push-action@/.test(step.uses ?? '')) {
        const context = posix.normalize(String(step.with?.context ?? '.'));
        const dockerfile = String(step.with?.file ?? posix.join(context, 'Dockerfile'));
        if (/\$\{\{/.test(context + dockerfile)) {
          throw new Error(`${at} takes its Dockerfile or context from an expression. Name them.`);
        }
        images.push({ dockerfile: posix.normalize(dockerfile), context, step: at });
      }
      if (!step.run) continue;
      for (const text of withCalledScripts(root, files, step.run, dir)) {
        for (const words of shellCommands(text)) {
          const image = builtImage(words, dir);
          if (image === 'unreadable') {
            throw new Error(
              `${at} builds an image with a command this check cannot read. ` +
                'Use docker/build-push-action with a literal context and file.',
            );
          }
          if (image) images.push({ ...image, step: at });
        }
      }
    }
  }
  return images;
}

function withoutComments(script: string): string {
  return script.replace(/^\s*#.*\n?/gm, '');
}

/** Files of the checkout that a commit of it would hold. */
export function repoFiles(root: string): string[] {
  const out = execFileSync('git', ['ls-files', '-z', '-co', '--exclude-standard'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 << 20,
  });
  return [...new Set(out.split('\0'))].filter((f) => f && existsSync(path.join(root, f)));
}

// ── Build context ───────────────────────────────────────────────────────────

/** A Dockerfile or .dockerignore pattern as a RegExp over `/`-separated paths. */
function globToRegExp(pattern: string, andBelow: boolean): RegExp {
  const body = pattern
    .split('/')
    .map((part, i, parts) => {
      if (part === '**') return i === parts.length - 1 ? '.*' : '(?:.*/)?';
      const text = part
        .replace(/[.+^${}()|\\]/g, '\\$&')
        .replace(/\*/g, '[^/]*')
        .replace(/\?/g, '[^/]');
      return i === parts.length - 1 ? text : `${text}/`;
    })
    .join('');
  return new RegExp(`^${body}${andBelow ? '(?:/.*)?' : ''}$`);
}

function ignoreFilter(text: string): (file: string) => boolean {
  const rules = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const keep = line.startsWith('!');
      const pattern = posix.normalize(keep ? line.slice(1).trim() : line).replace(/^\/|\/$/g, '');
      return { keep, match: globToRegExp(pattern, true) };
    });
  return (file) => rules.reduce((out, rule) => (rule.match.test(file) ? !rule.keep : out), false);
}

// ── Dockerfile ──────────────────────────────────────────────────────────────

interface Instruction {
  name: string;
  args: string;
  line: number;
}

function parseDockerfile(text: string): Instruction[] {
  const instructions: Instruction[] = [];
  let open: Instruction | null = null;
  text.split(/\r?\n/).forEach((raw, i) => {
    if (/^\s*#/.test(raw) || (open && !raw.trim())) return;
    const continues = /\\\s*$/.test(raw);
    const part = raw.replace(/\\\s*$/, '');
    if (open) {
      open.args += ` ${part}`;
    } else {
      const match = part.match(/^\s*([A-Za-z]+)\s+([\s\S]*)$/);
      if (!match) return;
      open = { name: match[1].toUpperCase(), args: match[2], line: i + 1 };
      instructions.push(open);
    }
    if (!continues) open = null;
  });
  return instructions;
}

/** What is known to be in a stage's file system at one point of its build. */
class Stage {
  workdir = '/';
  /** Image path to repo path. */
  files = new Map<string, string>();
  /** `node_modules` folders `npm ci` filled, with the packages in them. */
  installed = new Map<string, Set<string>>();
  /** Paths a RUN made, a file or a folder. */
  made = new Set<string>();
  /** Set when a RUN bundles: only what the bundle imports leaves such a stage. */
  bundles = false;
  /** Still exactly an image from a registry, whose content is not known. */
  isRegistryImage = false;
  folderCopies = new Set<string>();

  copy(): Stage {
    const next = new Stage();
    next.workdir = this.workdir;
    next.files = new Map(this.files);
    next.installed = new Map(this.installed);
    next.made = new Set(this.made);
    return next;
  }

  resolve(p: string): string {
    return posix.resolve(this.workdir, p);
  }

  /** A path that is there without being a file of the repo. */
  hasOther(p: string): boolean {
    for (const made of this.made) if (p === made || p.startsWith(`${made}/`)) return true;
    for (const [dir, names] of this.installed) {
      if (p === dir || p.startsWith(`${dir}/.bin/`)) return true;
      const pkg = p.startsWith(`${dir}/`) && packageName(p.slice(dir.length + 1));
      if (pkg && names.has(pkg)) return true;
    }
    return false;
  }

  hasFolder(p: string): boolean {
    const prefix = p === '/' ? '/' : `${p}/`;
    for (const file of this.files.keys()) if (file.startsWith(prefix)) return true;
    return false;
  }

  hasPackage(from: string, pkg: string): boolean {
    for (let dir = posix.dirname(from); ; dir = posix.dirname(dir)) {
      if (this.installed.get(posix.join(dir, 'node_modules'))?.has(pkg)) return true;
      if (dir === '/') return false;
    }
  }
}

/** The commands of a shell script, split into words; quoting is respected. */
function shellCommands(script: string): string[][] {
  const commands: string[][] = [[]];
  let word: string | null = null;
  const endWord = () => {
    if (word !== null) commands.at(-1)!.push(word);
    word = null;
  };
  for (const [part] of withoutComments(script)
    .replace(/\\\r?\n/g, ' ')
    .matchAll(/'[^']*'|"(?:\\.|[^"\\])*"|\\.|[;|&\n()]+|[^\S\n]+|[^\s'"\\;|&()]+/gs)) {
    if (/^[;|&\n()]/.test(part)) {
      endWord();
      commands.push([]);
    } else if (/^\s/.test(part)) endWord();
    else word = (word ?? '') + (/^['"]/.test(part) ? part.slice(1, -1) : part);
  }
  endWord();
  return commands.filter((words) => words.length > 0);
}

function packageName(specifier: string): string {
  return specifier
    .split('/')
    .slice(0, specifier.startsWith('@') ? 2 : 1)
    .join('/');
}

// ── The check ───────────────────────────────────────────────────────────────

export interface ImageReport {
  problems: string[];
  /** Repo paths of the scripts and bundles found in the Dockerfile. */
  programs: string[];
  /** Repo files that end up in the image or that its build uses. */
  inputs: string[];
}

export interface ImageOptions {
  /** Image paths made by a command this check does not read, such as a Go build. */
  generated?: string[];
  /** Files the bundles and programs mention without needing them, with the reason. */
  notNeeded?: Record<string, string>;
}

interface Graph {
  files: string[];
  imports: Array<{ from: string; to: string }>;
  packages: Array<{ from: string; name: string }>;
  unresolved: string[];
}

export async function checkImage(
  root: string,
  image: Pick<WorkflowImage, 'dockerfile' | 'context'>,
  options: ImageOptions = {},
  files = repoFiles(root),
): Promise<ImageReport> {
  const problems = new Set<string>();
  const programs = new Set<string>();
  const inputs = new Set<string>([image.dockerfile]);
  const graphs = new Map<string, Promise<Graph>>();
  const read = (file: string) => readFileSync(path.join(root, file), 'utf8');

  if (!files.includes(image.dockerfile)) {
    return { problems: [`${image.dockerfile} does not exist`], programs: [], inputs: [] };
  }
  const inContext = image.context === '.' ? '' : `${image.context}/`;
  const ignoreFile = [`${image.dockerfile}.dockerignore`, `${inContext}.dockerignore`].find((f) =>
    files.includes(f),
  );
  const ignored = ignoreFile ? ignoreFilter(read(ignoreFile)) : () => false;
  if (ignoreFile) inputs.add(ignoreFile);
  /** Context path to repo path. */
  const context = new Map(
    files
      .filter((f) => f.startsWith(inContext))
      .map((f) => [f.slice(inContext.length), f] as const)
      .filter(([f]) => !ignored(f)),
  );
  const provided = new Set(context.values());

  const pathsFrom = new Map<string, string[]>();
  const ownPaths = (file: string, at: string) => {
    const key = `${file}\0${at}`;
    if (!pathsFrom.has(key)) pathsFrom.set(key, ownLocationPaths(read(file), at));
    return pathsFrom.get(key)!;
  };
  const graphOf = (entry: string) => {
    if (!graphs.has(entry)) graphs.set(entry, moduleGraph(root, entry));
    return graphs.get(entry)!;
  };

  /**
   * Checks what the program at `at` needs: its imports, their packages and, unless it
   * is being bundled, the files it reads. `packagesFrom` names packages that a build
   * tool always takes from its own folder.
   */
  const checkProgram = async (
    stage: Stage,
    at: string,
    where: string,
    { bundled = false, packagesFrom = {} as Record<string, string> } = {},
  ) => {
    const entry = stage.files.get(at);
    if (!entry) {
      const bundle = bundles.find((b) => b.stage === stage && b.out === at);
      if (bundle) checkReads(stage, (await graphOf(bundle.entry)).files, () => at, where);
      else if (!stage.hasOther(at))
        problems.add(`${where} runs ${at}, which the stage does not have`);
      return;
    }
    programs.add(entry);
    inputs.add(entry);
    if (!MODULE.test(entry)) return;
    /** Where a file of the checkout would be for `entry` to be at `at`. */
    const inImage = (file: string) =>
      posix.resolve(posix.dirname(at), posix.relative(posix.dirname(entry), file));
    const graph = await graphOf(entry);
    for (const text of graph.unresolved) problems.add(`${where}: ${text}`);
    for (const { from, to } of graph.imports) {
      const installed = /(^|\/)node_modules\//.test(to);
      if (installed ? !stage.hasOther(inImage(to)) : stage.files.get(inImage(to)) !== to) {
        problems.add(`${where} needs ${to} (imported by ${from}), which is not at ${inImage(to)}`);
      }
      if (!installed) inputs.add(to);
    }
    for (const { from, name } of graph.packages) {
      if (!stage.hasPackage(packagesFrom[name] ?? inImage(from), name)) {
        problems.add(
          `${where} needs the package ${name} (imported by ${from}), not installed there`,
        );
      }
    }
    if (bundled) return;
    const readers = new Set(graph.files);
    // A server also starts scripts of its folder that it does not import.
    const top = `${posix.dirname(entry)}/`;
    if (/^(CMD|ENTRYPOINT)/.test(where)) {
      for (const file of stage.files.values()) if (file.startsWith(top)) readers.add(file);
    }
    checkReads(stage, readers, inImage, where);
  };

  /** Checks the files `readers` find next to themselves, each running at `locate(file)`. */
  const checkReads = (
    stage: Stage,
    readers: Iterable<string>,
    locate: (file: string) => string,
    where: string,
  ) => {
    for (const file of readers) {
      if (!MODULE.test(file) || TEST_FILE.test(file)) continue;
      if (!read(file).includes('import.meta.')) continue;
      const places = ownPaths(file, locate(file));
      ownPaths(file, `/${file}`).forEach((found, i) => {
        const target = found.slice(1);
        // The reader's own folders are only where its paths start from.
        if (!target || file.startsWith(`${target}/`)) return;
        if (target in (options.notNeeded ?? {})) return;
        const missing = missingAt(stage, target, places[i]);
        if (missing) problems.add(`${where} needs ${missing} (read by ${file}) at ${places[i]}`);
        else if (files.includes(target)) inputs.add(target);
      });
    }
  };

  /** What is missing of repo path `target` at `at`, or null when it is all there. */
  const missingAt = (stage: Stage, target: string, at: string): string | null => {
    if (stage.hasOther(at)) return null;
    if (files.includes(target)) return stage.files.get(at) === target ? null : target;
    const below = files.filter((f) => f.startsWith(`${target}/`));
    if (below.length > 0) {
      const expected = below.filter((f) => provided.has(f));
      const all = expected.every((f) => stage.files.get(at + f.slice(target.length)) === f);
      return all && expected.length > 0 ? null : `${target}/`;
    }
    // Nothing in the repo: either made at run time beside files that are there, or
    // made by a build step whose output this stage would have to copy.
    return stage.hasFolder(posix.dirname(at)) ? null : target;
  };

  const runNpm = async (stage: Stage, cwd: string, args: string[], where: string) => {
    const manifest = stage.files.get(posix.join(cwd, 'package.json'));
    const scriptsOf = (names: string[]) => {
      const scripts = (JSON.parse(read(manifest!)).scripts ?? {}) as Record<string, string>;
      return names.flatMap((name) => scripts[name] ?? []);
    };
    if (args[0] === 'run') {
      if (!manifest) {
        problems.add(`${where} runs npm run ${args[1]} in ${cwd} without its package.json`);
        return;
      }
      for (const script of scriptsOf([`pre${args[1]}`, args[1], `post${args[1]}`])) {
        await runShell(stage, script, where, cwd);
      }
      return;
    }
    if (!/^(ci|i|install)$/.test(args[0] ?? '') || args.some((a) => /^(-g|--global)$/.test(a))) {
      return;
    }
    const lock = stage.files.get(posix.join(cwd, 'package-lock.json'));
    if (!manifest || !lock) {
      problems.add(`${where} installs packages in ${cwd} without package.json and its lock file`);
      return;
    }
    inputs.add(manifest).add(lock);
    const production = args.some((a) => /^--(omit=dev|production)$/.test(a));
    const packages = JSON.parse(read(lock)).packages as Record<string, { dev?: boolean }>;
    const names = Object.entries(packages)
      .filter(
        ([key, pkg]) => /^node_modules\/(@[^/]+\/)?[^/]+$/.test(key) && !(production && pkg.dev),
      )
      .map(([key]) => key.slice('node_modules/'.length));
    stage.installed.set(posix.join(cwd, 'node_modules'), new Set(names));
    if (!args.includes('--ignore-scripts')) {
      for (const script of scriptsOf(['preinstall', 'install', 'postinstall', 'prepare'])) {
        await runShell(stage, script, where, cwd);
      }
    }
  };

  const runBundler = async (stage: Stage, cwd: string, args: string[], where: string) => {
    const entry = args.find((a) => !a.startsWith('-'));
    const outfile = args.find((a) => a.startsWith('--outfile='))?.slice('--outfile='.length);
    if (!entry || !outfile || !args.includes('--bundle')) {
      problems.add(`${where} calls esbuild without one entry, --bundle and --outfile=<path>`);
      return;
    }
    const out = posix.resolve(cwd, outfile);
    stage.bundles = true;
    stage.made.add(out);
    const source = stage.files.get(posix.resolve(cwd, entry));
    if (source) bundles.push({ stage, entry: source, out });
    await checkProgram(stage, posix.resolve(cwd, entry), where, { bundled: true });
  };

  const runVite = async (stage: Stage, cwd: string, where: string) => {
    const page = posix.join(cwd, 'index.html');
    const html = stage.files.get(page);
    await checkProgram(stage, posix.join(cwd, 'vite.config.ts'), where);
    if (!html) {
      problems.add(`${where} runs vite build without ${page}`);
      return;
    }
    for (const [, src] of read(html).matchAll(/<script[^>]*\ssrc="(\/src\/[^"]+)"/g)) {
      // @vitejs/plugin-react has Vite take these two from the app, whoever imports them.
      const packagesFrom = { react: page, 'react-dom': page };
      await checkProgram(stage, posix.join(cwd, src), where, { packagesFrom });
    }
    stage.made.add(posix.join(cwd, 'dist'));
  };

  const runCommand = async (stage: Stage, cwd: string, words: string[], where: string) => {
    let args = words;
    while (/^(exec|sudo|then|do|else|if|!|\w+=.*)$/s.test(args[0] ?? '')) args = args.slice(1);
    if (/(^|\/)tini$/.test(args[0] ?? '')) args = args.slice(args.indexOf('--') + 1);
    if (args[0] === 'npx') args = args.slice(1).filter((a, i) => i > 0 || !a.startsWith('-'));
    const [command = '', ...rest] = args;
    const tool = posix.basename(command);
    if (tool === 'npm') return runNpm(stage, cwd, rest, where);
    if (tool === 'esbuild') return runBundler(stage, cwd, rest, where);
    if (tool === 'vite' && rest[0] === 'build') return runVite(stage, cwd, where);
    const interpreter = /^(node|tsx|bash|sh)$/.test(tool);
    const script = interpreter ? rest.find((a) => !a.startsWith('-')) : command;
    if (interpreter && rest.some((a) => /^(-e|-c|-p|--eval|-s)$/.test(a))) return;
    if (!script || !SCRIPT.test(script) || /[$`]/.test(script)) return;
    // A bare name is looked up on PATH.
    const at = script.includes('/') || interpreter ? posix.resolve(cwd, script) : null;
    if (!at) return;
    await checkProgram(stage, at, where);
    const shell = stage.files.get(at);
    if (!shell?.endsWith('.sh')) return;
    for (const called of shellCommands(read(shell))) {
      // Only absolute paths: where the script changes directory is not followed.
      const [program, target = ''] = called.filter((w) => w !== 'exec');
      if (/^(node|tsx|bash|sh)$/.test(program) && target.startsWith('/')) {
        await runCommand(stage, cwd, called, `${where}, through ${shell},`);
      }
    }
  };

  const runShell = async (stage: Stage, script: string, where: string, from = stage.workdir) => {
    let cwd = from;
    for (const words of shellCommands(script)) {
      if (words[0] === 'cd' && words[1]) cwd = posix.resolve(cwd, words[1]);
      else await runCommand(stage, cwd, words, where);
    }
  };

  const copy = (stage: Stage, { args, line }: Instruction, stages: Map<string, Stage>) => {
    const where = `${image.dockerfile}:${line}`;
    const words = args.trim().startsWith('[')
      ? (JSON.parse(args) as string[])
      : args.trim().split(/\s+/);
    const from = words.find((w) => w.startsWith('--from='))?.slice('--from='.length);
    const paths = words.filter((w) => !w.startsWith('--'));
    const dest = paths.pop()!;
    if (/[$]|<</.test(paths.join(' ') + dest)) {
      problems.add(`${where}: COPY with a variable or a heredoc, which this check cannot read`);
      return;
    }
    const target = stage.resolve(dest);
    const intoFolder = paths.length > 1 || /(^|\/)\.?$/.test(dest);
    const place = (src: string) => (intoFolder ? posix.join(target, posix.basename(src)) : target);
    const source = from === undefined ? null : stages.get(from);
    if (from !== undefined && (!source || source.isRegistryImage)) {
      // An image from a registry: take its content as given.
      for (const src of paths) stage.made.add(place(src));
      return;
    }
    stage.isRegistryImage = false;
    for (const raw of paths) {
      if (/^https?:/.test(raw)) {
        stage.made.add(place(raw));
        continue;
      }
      const tree = source ? source.files : context;
      const src = source ? posix.resolve('/', raw) : posix.join('.', raw.replace(/^\//, ''));
      const clean = src.length > 1 ? src.replace(/\/$/, '') : src;
      if (source?.hasOther(clean)) {
        // Packages keep being packages; anything else keeps its name.
        const packages = source.installed.get(clean);
        if (packages) stage.installed.set(target, packages);
        else stage.made.add(source.made.has(clean) && !SCRIPT.test(clean) ? target : place(clean));
        const bundle = bundles.find((b) => b.stage === source && b.out === clean);
        if (bundle) bundles.push({ ...bundle, stage, out: place(clean) });
        continue;
      }
      const one = globToRegExp(clean, false);
      const below = clean === '.' || clean === '/' ? /^/ : globToRegExp(clean, true);
      let found = 0;
      for (const [name, file] of [...tree]) {
        if (one.test(name)) {
          stage.files.set(place(name), file);
          if (!source) inputs.add(file);
        } else if (below.test(name)) {
          // A folder's content goes into the target, without the folder's own name.
          const depth = clean === '.' || clean === '/' ? 0 : clean.split('/').length;
          stage.files.set(posix.join(target, name.split('/').slice(depth).join('/')), file);
          if (!source) stage.folderCopies.add(file);
        } else continue;
        found++;
      }
      if (source) {
        for (const [dir, names] of source.installed) {
          if (dir.startsWith(`${clean}/`)) {
            stage.installed.set(target + dir.slice(clean.length), names);
            found++;
          }
        }
      }
      if (found > 0) continue;
      const onDisk = !source && files.some((f) => one.test(f) || below.test(f));
      problems.add(
        source
          ? `${where}: COPY --from=${from} takes ${clean}, which that stage does not have`
          : `${where}: COPY source ${raw} ` +
              (onDisk ? `is left out by ${ignoreFile}` : 'does not exist in the repo'),
      );
    }
  };

  /** Where each bundle is in each stage, and the repo path of its entry. */
  const bundles: Array<{ stage: Stage; entry: string; out: string }> = [];
  const stages = new Map<string, Stage>();
  let stage = new Stage();
  let count = 0;
  const all: Stage[] = [];
  for (const instruction of parseDockerfile(read(image.dockerfile))) {
    const where = `${image.dockerfile}:${instruction.line}`;
    const { name, args } = instruction;
    if (name === 'FROM') {
      const [base, , alias] = args.split(/\s+/).filter((w) => !w.startsWith('--'));
      const parent = stages.get(base);
      stage = parent?.copy() ?? new Stage();
      stage.isRegistryImage = parent?.isRegistryImage ?? true;
      for (const p of options.generated ?? []) stage.made.add(p);
      stages.set(String(count++), stage);
      if (alias) stages.set(alias, stage);
      all.push(stage);
    } else if (name === 'WORKDIR') {
      stage.workdir = stage.resolve(args.trim());
    } else if (name === 'COPY' || name === 'ADD') {
      copy(stage, instruction, stages);
    } else if (name === 'RUN') {
      stage.isRegistryImage = false;
      await runShell(stage, args.replace(/^(--\S+\s+)+/, ''), where);
    } else if (name === 'CMD' || name === 'ENTRYPOINT') {
      const start = `${name} of ${where}`;
      if (args.trim().startsWith('[')) {
        await runCommand(stage, stage.workdir, JSON.parse(args) as string[], start);
      } else {
        await runShell(stage, args, start);
      }
    }
  }
  for (const s of all) if (!s.bundles) for (const file of s.folderCopies) inputs.add(file);
  return { problems: [...problems], programs: [...programs].sort(), inputs: [...inputs].sort() };
}

/** The repo files `entry` loads, and the packages each of them asks for. */
async function moduleGraph(root: string, entry: string): Promise<Graph> {
  const graph: Graph = { files: [entry], imports: [], packages: [], unresolved: [] };
  const rel = (file: string) => path.relative(root, file).split(path.sep).join('/');
  const builtins = new Set(builtinModules);
  const collect: Plugin = {
    name: 'collect',
    setup(b) {
      b.onResolve({ filter: /.*/ }, async (args) => {
        if (args.kind === 'entry-point' || args.pluginData === 'inner') return undefined;
        const from = rel(args.importer);
        const specifier = args.path.replace(/[?#].*$/, '');
        const outside = { path: args.path, external: true };
        if (/^(node:|data:|https?:)/.test(specifier) || builtins.has(specifier)) return outside;
        const result = await b.resolve(specifier, {
          resolveDir: args.resolveDir,
          importer: args.importer,
          kind: args.kind,
          pluginData: 'inner',
        });
        const local = /^\.{0,2}\//.test(specifier) || /^\.{1,2}$/.test(specifier);
        const installed = rel(path.resolve(args.resolveDir, specifier));
        if (local && /(^|\/)node_modules\//.test(installed)) {
          graph.imports.push({ from, to: installed });
          return outside;
        }
        const to = path.isAbsolute(result.path) ? rel(result.path) : '';
        if (to && !to.startsWith('..') && !/(^|\/)node_modules\//.test(to)) {
          graph.imports.push({ from, to });
          if (!graph.files.includes(to)) graph.files.push(to);
          return MODULE.test(to) ? { path: result.path } : outside;
        }
        if (local) graph.unresolved.push(`${from} imports ${args.path}, which does not exist`);
        else graph.packages.push({ from, name: packageName(specifier) });
        return outside;
      });
    },
  };
  await build({
    absWorkingDir: root,
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    jsx: 'automatic',
    write: false,
    logLevel: 'silent',
    plugins: [collect],
  });
  return graph;
}

// ── All images against their checks ─────────────────────────────────────────

/** What a check says about one image, beyond what its Dockerfile shows. */
export interface ImageCheck extends ImageOptions {
  /** Every script and bundle the image runs, so that one the check loses sight of fails it. */
  programs: string[];
}

/** Problems of every image the workflows build, by Dockerfile. */
export async function checkWorkflowImages(
  root: string,
  checks: Record<string, ImageCheck>,
): Promise<{ problems: string[]; reports: Map<string, ImageReport & WorkflowImage> }> {
  const files = repoFiles(root);
  const problems: string[] = [];
  const reports = new Map<string, ImageReport & WorkflowImage>();
  for (const image of workflowImages(root, files)) {
    const { dockerfile, step } = image;
    const known = reports.get(dockerfile);
    if (known) {
      if (known.context !== image.context) {
        problems.push(`${dockerfile} is built from ${known.context} and from ${image.context}`);
      }
      continue;
    }
    const check = checks[dockerfile];
    const report = await checkImage(root, image, check, files);
    reports.set(dockerfile, { ...image, ...report });
    problems.push(...report.problems);
    if (!check) {
      problems.push(`${dockerfile} has no check, but "${step}" builds it`);
    } else if (report.programs.join() !== [...check.programs].sort().join()) {
      problems.push(
        `${dockerfile} runs [${report.programs.join(', ')}], ` +
          `but its check lists [${check.programs.join(', ')}]`,
      );
    }
  }
  for (const dockerfile of Object.keys(checks)) {
    if (!reports.has(dockerfile))
      problems.push(`${dockerfile} has a check, but no workflow builds it`);
  }
  return { problems, reports };
}
