/**
 * Located lint and typecheck failures read from a failed Finalize step's
 * output: ESLint (stylish and unix formats) and tsc (plain and pretty). The
 * step runner hands over the output it already holds when a step fails; this
 * module parses it once and the store keeps the result (log-failures-store.ts).
 *
 * ci.yaml steps are free-form shell, so detection goes by output shape, never
 * by job or step name.
 */
import { existsSync, readdirSync, readFileSync } from 'fs';
import { join, posix } from 'path';
import { stripAnsi } from '../ansi-strip.js';
import { FINALIZE_RUNNER_WORKSPACE } from './runner-images.js';

export type LogFailureKind = 'lint' | 'typecheck';

export interface LogFailure {
  kind: LogFailureKind;
  /** Repo-relative; null when the reported path could not be placed in the repo. */
  file: string | null;
  line: number | null;
  column: number | null;
  /** Includes the ESLint rule id or the TS code. */
  message: string;
}

/** A parsed failure before its path is placed in the repo. */
export interface RawLogFailure {
  kind: LogFailureKind;
  path: string;
  line: number;
  column: number;
  message: string;
  severity: 'error' | 'warning';
  /**
   * The npm scripts that may still be running when the line was printed,
   * oldest first: the log shows where a script starts, never where it ends.
   * A script that runs no package manager cannot have started a later one, so
   * it is known to be done once another header appears; one that does may be
   * the later script's parent and stays.
   */
  scripts: readonly NpmScript[];
}

/** An npm (or pnpm) script run, from its header and echoed command lines. */
export interface NpmScript {
  packageName: string;
  /** The package directory pnpm prints in its header. */
  packageDir: string | null;
  /** The command npm echoed for it; null when none was echoed. */
  command: string | null;
}

/** Where a raw path was printed from, as far as the output tells. */
export type PathHints = Pick<RawLogFailure, 'kind' | 'scripts'>;

export const LOG_FAILURE_MESSAGE_MAX = 1_000;
const TSC_CONTINUATION_MAX = 4;

const TSC_PLAIN_RE = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/;
const TSC_PRETTY_RE = /^(.+?):(\d+):(\d+) - error (TS\d+): (.*)$/;
const ESLINT_UNIX_RE = /^(.+?):(\d+):(\d+): (.*) \[(Error|Warning)(?:\/([^\]\s]+))?\]$/;
const ESLINT_ROW_RE = /^\s+(\d+):(\d+)\s+(error|warning)\s+(.+?)(?:\s{2,}(\S+))?\s*$/;
const ESLINT_TOO_MANY_WARNINGS_RE = /ESLint found too many warnings/;
/** ESLint's stylish formatter prints each file as an absolute path. */
const FILE_HEADER_RE = /^(?:\/|[A-Za-z]:[\\/]).*\.[A-Za-z0-9]+$/;
/** npm `> name@version script`, pnpm adds ` <absolute dir>`. */
const NPM_HEADER_RE = /^> ((?:@[^/\s]+\/)?[^@\s]+)@\S+ \S+(?: (\/.*|[A-Za-z]:[\\/].*))?$/;
const NPM_COMMAND_RE = /^> (.+)$/;

/** A message cut to {@link LOG_FAILURE_MESSAGE_MAX} characters. */
export function clipLogFailureMessage(message: string): string {
  return message.length > LOG_FAILURE_MESSAGE_MAX
    ? `${message.slice(0, LOG_FAILURE_MESSAGE_MAX - 1)}…`
    : message;
}

/** A simple command's words, or the start or end of a subshell. */
type ShellToken = { words: string[] } | { subshell: 'start' | 'end' };

/** A `cd` target as written; null when the text cannot tell where it goes. */
type CdTarget = string | null;

const UNKNOWN_WORD = '\u0000';
const CD_OPTION_RE = /^-[LPe@]+$/;

/** The directory a simple command (its words) changes to, or undefined when it does not. */
function cdOf(words: string[]): CdTarget | undefined {
  let i = 0;
  while (i < words.length && /^[A-Za-z_]\w*=/.test(words[i])) i += 1;
  const cmd = words[i];
  if (cmd === 'popd') return null;
  if (cmd !== 'cd' && cmd !== 'pushd') return undefined;
  let j = i + 1;
  while (j < words.length && CD_OPTION_RE.test(words[j])) j += 1;
  if (words[j] === '--') j += 1;
  const target = words[j];
  if (!target || target === '-' || target === UNKNOWN_WORD || target.startsWith('~')) return null;
  return target;
}

/**
 * A shell command (a ci.yaml `run`, or a command npm echoes) split into
 * simple commands with shell word rules: quotes, backslash escapes,
 * comments, and commands separated by newlines, `;`, `&`, `|` and
 * parentheses. A word with an expansion (`$`, backticks) is unknown.
 */
function splitShell(command: string): ShellToken[] {
  const out: ShellToken[] = [];
  let words: string[] = [];
  let word = '';
  let inWord = false;
  let unknown = false;
  let quote: '"' | "'" | null = null;
  let substitution = 0;
  const endWord = (): void => {
    if (inWord) words.push(unknown ? UNKNOWN_WORD : word);
    word = '';
    inWord = false;
    unknown = false;
  };
  const endCommand = (): void => {
    endWord();
    if (words.length > 0) out.push({ words });
    words = [];
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    const next = command[i + 1];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else word += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === '\\' && next !== undefined) {
        word += next;
        i += 1;
      } else {
        if (ch === '$' || ch === '`') unknown = true;
        word += ch;
      }
      continue;
    }
    if (ch === '\\') {
      if (next === '\n') i += 1;
      else if (next !== undefined) {
        word += next;
        inWord = true;
        i += 1;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
      continue;
    }
    if (ch === '#' && !inWord) {
      while (i + 1 < command.length && command[i + 1] !== '\n') i += 1;
      continue;
    }
    if (inWord && ch === '(' && word.endsWith('$')) {
      substitution += 1;
      word += ch;
      continue;
    }
    if (substitution > 0) {
      if (ch === '(') substitution += 1;
      if (ch === ')') substitution -= 1;
      word += ch;
      continue;
    }
    if (ch === '\n' || ch === ';' || ch === '&' || ch === '|') {
      endCommand();
      continue;
    }
    if (ch === '(' || ch === ')') {
      endCommand();
      out.push({ subshell: ch === '(' ? 'start' : 'end' });
      continue;
    }
    if (/\s/.test(ch)) {
      endWord();
      continue;
    }
    if (ch === '$' || ch === '`') unknown = true;
    word += ch;
    inWord = true;
  }
  endCommand();
  return out;
}

/**
 * Every ESLint and tsc error in `lines`. ESLint warnings are kept only for
 * an ESLint run that says it failed on them (`--max-warnings`) and reported
 * no errors; a run is bounded by npm script headers and that message.
 */
export function parseLogFailures(rawLines: string[]): RawLogFailure[] {
  const lines = rawLines.map((l) => stripAnsi(l).replace(/\r$/, ''));
  const out: RawLogFailure[] = [];
  // Replaced, never mutated, so each failure keeps the list as it stood.
  let scripts: readonly NpmScript[] = [];
  let stylishFile: string | null = null;
  // ESLint warnings fail a run only through --max-warnings, which that run
  // reports after its results: keep the warnings of such a run alone.
  let runStart = 0;
  const failingWarnings = new Set<RawLogFailure>();
  let lastTscPlain: RawLogFailure | null = null;
  let continuation = 0;

  const push = (f: Omit<RawLogFailure, 'scripts'>): RawLogFailure => {
    const full = { ...f, scripts };
    out.push(full);
    return full;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();

    if (lastTscPlain && /^\s{2,}\S/.test(line) && continuation < TSC_CONTINUATION_MAX) {
      lastTscPlain.message += `\n${trimmed}`;
      continuation += 1;
      continue;
    }
    lastTscPlain = null;

    if (ESLINT_TOO_MANY_WARNINGS_RE.test(line)) {
      const run = out.slice(runStart);
      if (!run.some((f) => f.kind === 'lint' && f.severity === 'error')) {
        for (const f of run) if (f.kind === 'lint') failingWarnings.add(f);
      }
      runStart = out.length;
      continue;
    }

    const header = NPM_HEADER_RE.exec(trimmed);
    if (header) {
      runStart = out.length;
      scripts = [
        ...scripts.filter((s) => s.command === null || runsPackageScripts(s.command)),
        { packageName: header[1], packageDir: header[2] ? header[2].trim() : null, command: null },
      ];
      stylishFile = null;
      continue;
    }
    const command = line.startsWith('> ') ? NPM_COMMAND_RE.exec(trimmed) : null;
    if (command) {
      const last = scripts[scripts.length - 1];
      const echoed = last?.command ? `${last.command}\n${command[1]}` : command[1];
      scripts = last
        ? [...scripts.slice(0, -1), { ...last, command: echoed }]
        : [{ packageName: '', packageDir: null, command: echoed }];
      continue;
    }

    const plain = TSC_PLAIN_RE.exec(trimmed);
    if (plain) {
      lastTscPlain = push({
        kind: 'typecheck',
        path: plain[1],
        line: Number(plain[2]),
        column: Number(plain[3]),
        message: `${plain[4]}: ${plain[5]}`,
        severity: 'error',
      });
      continuation = 0;
      stylishFile = null;
      continue;
    }
    const pretty = TSC_PRETTY_RE.exec(trimmed);
    if (pretty) {
      push({
        kind: 'typecheck',
        path: pretty[1],
        line: Number(pretty[2]),
        column: Number(pretty[3]),
        message: `${pretty[4]}: ${pretty[5]}`,
        severity: 'error',
      });
      stylishFile = null;
      continue;
    }
    const unix = ESLINT_UNIX_RE.exec(trimmed);
    if (unix) {
      push({
        kind: 'lint',
        path: unix[1],
        line: Number(unix[2]),
        column: Number(unix[3]),
        message: unix[6] ? `${unix[4]} (${unix[6]})` : unix[4],
        severity: unix[5] === 'Error' ? 'error' : 'warning',
      });
      stylishFile = null;
      continue;
    }

    const row = ESLINT_ROW_RE.exec(line);
    if (row && stylishFile) {
      push({
        kind: 'lint',
        path: stylishFile,
        line: Number(row[1]),
        column: Number(row[2]),
        message: row[5] ? `${row[4]} (${row[5]})` : row[4],
        severity: row[3] === 'error' ? 'error' : 'warning',
      });
      continue;
    }
    if (!trimmed) continue;
    // A stylish file header is an unindented absolute path followed by a row.
    if (!/^\s/.test(line) && FILE_HEADER_RE.test(trimmed)) {
      const next = lines.slice(i + 1).find((l) => l.trim() !== '');
      stylishFile = next && ESLINT_ROW_RE.test(next) ? trimmed : null;
      continue;
    }
    if (!/^\s/.test(line)) stylishFile = null;
  }

  const seen = new Set<string>();
  return out
    .filter((f) => f.severity === 'error' || failingWarnings.has(f))
    .filter((f) => {
      // The same diagnostic printed by two packages names two files.
      const key = [f.kind, f.path, f.line, f.column, f.message, JSON.stringify(f.scripts)].join(
        '\u0000',
      );
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((f) => ({ ...f, message: clipLogFailureMessage(f.message) }));
}

function toPosix(p: string): string {
  return p.trim().replace(/\\/g, '/');
}

function isAbsolutePath(p: string): boolean {
  return p.startsWith('/') || /^[A-Za-z]:\//.test(p);
}

/** `p` relative to the first root it sits under; null when it sits under none. */
function underRoot(p: string, roots: string[]): string | null {
  for (const root of roots) {
    const r = toPosix(root).replace(/\/+$/, '');
    if (!r) continue;
    const windows = /^[A-Za-z]:\//.test(r);
    const hay = windows ? p.toLowerCase() : p;
    const needle = windows ? r.toLowerCase() : r;
    if (hay === needle) return '';
    if (hay.startsWith(`${needle}/`)) return p.slice(r.length + 1);
  }
  return null;
}

/** A clean repo-relative path, or null when it climbs out of the repo. */
function cleanRelative(p: string): string | null {
  const n = posix.normalize(p.replace(/^\.\//, ''));
  if (!n || n === '.' || n.startsWith('../') || n === '..' || isAbsolutePath(n)) return null;
  return n.replace(/^\.\//, '');
}

/** A repo-relative directory (`''` for the root), or null when it climbs out of the repo. */
function cleanDir(p: string): string | null {
  const n = posix.normalize(p || '.');
  if (n === '.' || n === './') return '';
  if (n === '..' || n.startsWith('../') || isAbsolutePath(n)) return null;
  return n.replace(/^\.\//, '').replace(/\/+$/, '');
}

/** A simple command and the directory it runs in (repo-relative; null when unknown). */
export interface ShellCommand {
  dir: string | null;
  words: string[];
}

/**
 * The simple commands of a shell command with the directory each runs in,
 * starting at `start`. A `cd` moves from where the command before it left,
 * so `cd server && cd src && tsc` runs tsc in `server/src`; the end of a
 * subshell puts back the directory it started in. A `cd` the text cannot
 * resolve, or one leaving the repo, makes the directory unknown (null) until
 * an absolute `cd` inside the repo.
 */
export function shellCommands(
  command: string,
  start: string | null,
  roots: string[],
): ShellCommand[] {
  let cur = start;
  const saved: Array<string | null> = [];
  const out: ShellCommand[] = [];
  for (const token of splitShell(command)) {
    if ('subshell' in token) {
      if (token.subshell === 'start') saved.push(cur);
      else if (saved.length > 0) cur = saved.pop()!;
      continue;
    }
    const cd = cdOf(token.words);
    if (cd === undefined) {
      out.push({ dir: cur, words: token.words });
      continue;
    }
    const t = cd === null ? null : toPosix(cd);
    if (t === null) cur = null;
    else if (isAbsolutePath(t)) {
      const rel = underRoot(t, roots);
      cur = rel === null ? null : cleanDir(rel);
    } else cur = cur === null ? null : cleanDir(cur ? `${cur}/${t}` : t);
  }
  return out;
}

const PRODUCER_RE: Record<LogFailureKind, RegExp> = {
  typecheck: /\btsc\b|typecheck|type-check/i,
  lint: /eslint|\blint\b/i,
};

/** A command that runs the tool itself (tsc, eslint), not through a package script. */
const DIRECT_TOOL_RE: Record<LogFailureKind, RegExp> = {
  typecheck: /^(?:vue-)?tsc(?:\.js)?$/,
  lint: /^eslint(?:\.c?js|\.mjs)?$/,
};

function runsToolDirectly(command: ShellCommand, kind: LogFailureKind): boolean {
  return command.words.some((w) => DIRECT_TOOL_RE[kind].test(posix.basename(toPosix(w))));
}

const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
/** npm subcommands that run a package script (and print its header). */
const NPM_SCRIPT_SUBCOMMANDS = new Set([
  'run',
  'run-script',
  'rum',
  'urn',
  'test',
  't',
  'tst',
  'start',
  'stop',
  'restart',
]);
/** Subcommands that run a binary where the command is, with no script header. */
const EXEC_SUBCOMMANDS = new Set(['exec', 'x', 'dlx']);
/** Package-manager options that take a value. */
const VALUE_OPTIONS = new Set([
  '--prefix',
  '-C',
  '--dir',
  '--cwd',
  '-w',
  '--workspace',
  '--filter',
  '-F',
]);
/** Options that move the working directory of what the package manager runs. */
const DIR_OPTIONS = new Set(['-C', '--dir', '--cwd']);

/** How a command uses a package manager, when it does. */
interface PackageManagerCall {
  /** It runs a package script, which prints its own npm header. */
  script: boolean;
  /** A directory option (`pnpm -C dir`, `yarn --cwd dir`, `npm --prefix dir`). */
  dirOption: { name: string; value: string } | null;
}

function packageManagerCall(command: ShellCommand): PackageManagerCall | null {
  const words = command.words;
  let i = 0;
  while (i < words.length && /^[A-Za-z_]\w*=/.test(words[i])) i += 1;
  const program = posix.basename(toPosix(words[i] ?? ''));
  if (!PACKAGE_MANAGERS.has(program)) return null;
  let dirOption: PackageManagerCall['dirOption'] = null;
  let sub: string | undefined;
  for (let j = i + 1; j < words.length; j += 1) {
    const w = words[j];
    if (w === '--') break;
    if (!w.startsWith('-')) {
      sub = w;
      break;
    }
    const eq = w.indexOf('=');
    const name = eq === -1 ? w : w.slice(0, eq);
    const value = eq === -1 ? words[j + 1] : w.slice(eq + 1);
    if (DIR_OPTIONS.has(name) || name === '--prefix') {
      if (value !== undefined) dirOption = { name, value };
    }
    if (VALUE_OPTIONS.has(name) && eq === -1) j += 1;
  }
  if (sub === undefined) return { script: false, dirOption };
  if (EXEC_SUBCOMMANDS.has(sub)) return { script: false, dirOption };
  if (program === 'npm') return { script: NPM_SCRIPT_SUBCOMMANDS.has(sub), dirOption };
  // pnpm, yarn and bun run a script by name too (`pnpm typecheck`), unless
  // it names a binary (`yarn tsc`), which they execute in place.
  const binary = runsToolDirectly(command, 'typecheck') || runsToolDirectly(command, 'lint');
  return { script: sub === 'run' || !binary, dirOption };
}

/**
 * The directory a command's own work happens in: its shell directory, moved
 * by `pnpm -C` / `yarn --cwd`. `npm --prefix` moves a script's package but
 * not where `npm exec` runs, so it leaves the directory unknown.
 */
function effectiveDir(command: ShellCommand, roots: string[]): string | null {
  const opt = packageManagerCall(command)?.dirOption;
  if (!opt) return command.dir;
  if (opt.name === '--prefix') return null;
  const v = toPosix(opt.value);
  if (isAbsolutePath(v)) {
    const rel = underRoot(v, roots);
    return rel === null ? null : cleanDir(rel);
  }
  if (command.dir === null || v.includes('$')) return null;
  return cleanDir(command.dir ? `${command.dir}/${v}` : v);
}

/** Whether the command runs a package script, which prints its own header and output. */
function runsPackageScript(command: ShellCommand): boolean {
  return packageManagerCall(command)?.script ?? false;
}

/** Whether a shell command runs a package script, so may have started a later one. */
function runsPackageScripts(command: string): boolean {
  return splitShell(command).some(
    (t) => 'words' in t && runsPackageScript({ dir: null, words: t.words }),
  );
}

/**
 * Whether the command could itself print a `kind` failure: it runs the tool
 * (directly or through `npm exec`, `npx`, `pnpm exec`, ...), or it looks like
 * a typecheck or lint command and is not a package script run.
 */
function mayProduce(command: ShellCommand, kind: LogFailureKind): boolean {
  if (runsToolDirectly(command, kind)) return true;
  return PRODUCER_RE[kind].test(command.words.join(' ')) && !runsPackageScript(command);
}

export interface PathContext {
  /** Where the repo is checked out, as the step saw it and as the Hub sees it. */
  roots: string[];
  /** The step's own command (its ci.yaml `run`). */
  stepCommand: string;
  /** npm package name to its repo-relative directory. */
  packageDirs?: Map<string, string>;
  /** Whether a repo-relative file exists; absent when the checkout cannot be read. */
  exists?: (repoRelative: string) => boolean;
}

/**
 * Place a reported path in the repo. Absolute paths must sit under a root.
 *
 * A relative path is relative to the directory of whatever printed it, and
 * the log cannot say what that was: an npm header shows a script started,
 * never where its output ends. So every source that may still be running is
 * a candidate: each npm script that may still be running (see
 * {@link RawLogFailure.scripts}; its echoed command run from its package
 * directory) and the step command. Only commands that may produce this kind
 * of failure count ({@link mayProduce}); when none does, every command of
 * every source does, except package script runs, which print nothing of
 * their own. Tool runs through a package manager (`npm exec tsc`) count,
 * in the directory the package manager runs them in. The path is placed
 * only when exactly one candidate holds the file (exactly one candidate when
 * the checkout cannot be read); an unknown directory, or files in two
 * candidates, leave it unplaced.
 */
export function placeLogPath(raw: string, hints: PathHints, ctx: PathContext): string | null {
  const p = toPosix(raw);
  if (!p) return null;
  if (isAbsolutePath(p)) {
    const rel = underRoot(p, ctx.roots);
    return rel ? cleanRelative(rel) : null;
  }
  const sources: ShellCommand[][] = hints.scripts.map((script) => {
    const named = script.packageName ? ctx.packageDirs?.get(script.packageName) : undefined;
    const pnpm = script.packageDir ? underRoot(toPosix(script.packageDir), ctx.roots) : null;
    // A script runs in its package directory; unknown when it cannot be found.
    const base =
      (pnpm !== null ? cleanDir(pnpm) : null) ?? named ?? (script.packageName ? null : '');
    return script.command
      ? shellCommands(script.command, base, ctx.roots)
      : [{ dir: base, words: [] }];
  });
  sources.push(shellCommands(ctx.stepCommand, '', ctx.roots));
  // A package script run prints no diagnostics of its own: its script does.
  const all = sources
    .flat()
    .filter((c) => !runsPackageScript(c))
    .map((c) => ({ ...c, dir: effectiveDir(c, ctx.roots) }));
  const producers = all.filter((c) => mayProduce(c, hints.kind));
  const dirs = (producers.length > 0 ? producers : all).map((c) => c.dir);
  if (dirs.length === 0) dirs.push('');
  if (dirs.includes(null)) return null;
  const candidates = [
    ...new Set(
      (dirs as string[])
        .map((d) => cleanRelative(d ? `${d}/${p}` : p))
        .filter((c): c is string => c !== null),
    ),
  ];
  const found = ctx.exists ? candidates.filter((c) => ctx.exists!(c)) : candidates;
  return found.length === 1 ? found[0] : null;
}

const PACKAGE_SCAN_SKIP = new Set(['node_modules', 'dist', 'build', 'coverage']);

/** npm package names to their directories, from the root and up to two levels below it. */
export function findPackageDirs(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const visit = (rel: string, depth: number): void => {
    const abs = rel ? join(root, rel) : root;
    try {
      const pkg = JSON.parse(readFileSync(join(abs, 'package.json'), 'utf8')) as { name?: unknown };
      if (typeof pkg.name === 'string' && !out.has(pkg.name)) out.set(pkg.name, rel);
    } catch {
      // no package here
    }
    if (depth >= 2) return;
    let entries: import('fs').Dirent[];
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.') || PACKAGE_SCAN_SKIP.has(e.name)) continue;
      visit(rel ? `${rel}/${e.name}` : e.name, depth + 1);
    }
  };
  visit('', 0);
  return out;
}

/**
 * The located lint and typecheck failures in a failed step's output. Paths
 * that cannot be placed in the repo lose their location; the failure stays.
 */
export function logFailuresFromStepOutput(args: {
  lines: string[];
  run: string;
  worktreePath: string;
}): LogFailure[] {
  const raw = parseLogFailures(args.lines);
  if (raw.length === 0) return [];
  const readable = existsSync(args.worktreePath);
  const ctx: PathContext = {
    roots: [args.worktreePath, FINALIZE_RUNNER_WORKSPACE],
    stepCommand: args.run,
    ...(readable
      ? {
          exists: (rel: string) => existsSync(join(args.worktreePath, rel)),
          ...(raw.some((f) => f.scripts.length > 0)
            ? { packageDirs: findPackageDirs(args.worktreePath) }
            : {}),
        }
      : {}),
  };
  const seen = new Set<string>();
  const out: LogFailure[] = [];
  for (const f of raw) {
    const file = placeLogPath(f.path, f, ctx);
    const failure: LogFailure = {
      kind: f.kind,
      file,
      line: file ? f.line : null,
      column: file ? f.column : null,
      message: clipLogFailureMessage(
        file ? f.message : `${f.path}:${f.line}:${f.column}: ${f.message}`,
      ),
    };
    const key = [failure.kind, file, failure.line, failure.column, failure.message].join('\u0000');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(failure);
  }
  return out;
}
