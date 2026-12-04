/**
 * Skill file paths in the prompt of a turn that runs on the owner's machine.
 *
 * A skill injection (`buildSkillInjection` in skill-invoke.ts) inlines the
 * SKILL.md body and then lists reference docs and the scripts directory by
 * absolute path. On a desktop-run turn the Hub builds that prompt, so the
 * paths are Hub paths that do not exist on the laptop.
 *
 * The Hub side (`placeholderRunnerSkillPaths`) rewrites only those listing
 * lines, putting a placeholder root in front of a path relative to one of:
 *
 * - `default`: the bundled default skills; the laptop has its own copy.
 * - `worktree`: the project repo; the laptop has a worktree of it. The Hub
 *   also sends these files (under `.worktree/` in the delivered set), so a
 *   skill the laptop's branch does not have yet still resolves.
 * - `delivered`: anything else (global or workspace skills). The Hub sends
 *   the files with the turn, text only and size-capped, and the laptop writes
 *   them to a per-session cache.
 *
 * The laptop side (`resolveRunnerSkillPaths`) swaps each placeholder for its
 * local root and drops any entry whose file is missing there (an app version
 * that differs from the Hub's), with one line saying what is not available.
 * No laptop path ever goes back to the Hub.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { RunnerSkillFile } from '../../shared/utils/desktopRunnerProtocol.js';
import {
  RUNNER_SKILL_FILE_MAX_BYTES,
  RUNNER_SKILL_FILES_MAX_COUNT,
  RUNNER_SKILL_FILES_MAX_TOTAL_BYTES,
  isSafeRunnerSkillFilePath,
} from '../../shared/utils/desktopRunnerProtocol.js';

export type RunnerSkillRoot = 'default' | 'worktree' | 'delivered';

const TOKEN_PREFIX = '{{agent-hub-skill-root:';
const TOKEN_SUFFIX = '}}';

export function runnerSkillRootToken(root: RunnerSkillRoot): string {
  return `${TOKEN_PREFIX}${root}${TOKEN_SUFFIX}`;
}

// The exact lines `buildSkillInjection` writes; nothing else is touched.
const LOADED_SKILL_RE = /^## Loaded Skill: /;
const REFERENCE_LINE_RE = /^- references\/(.+) — (\d+) bytes — `([^`]+)`$/;
const SCRIPTS_DIR_LINE_RE = /^Directory: `([^`]+)`$/;
const SCRIPT_ENTRY_RE = /^- ([^/\\`]+?)( \(executable\))?$/;
/** Delivered copies of repo files; generated skill dir names never start with a dot. */
const WORKTREE_FALLBACK_DIR = '.worktree';
const TOKEN_PATH_RE = /^\{\{agent-hub-skill-root:(default|worktree|delivered)\}\}\/(.*)$/;

type Section = 'none' | 'references' | 'scripts-header' | 'scripts';

function nextSection(line: string, current: Section): Section {
  if (LOADED_SKILL_RE.test(line)) return 'none';
  if (line === '### References') return 'references';
  if (line === '### Available scripts') return 'scripts-header';
  if (line.startsWith('#')) return 'none';
  return current;
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function toPosix(rel: string): string {
  return rel.split(path.sep).join('/');
}

function safeSegment(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_');
  return cleaned || 'skill';
}

export interface HubSkillRoots {
  /** The Hub's bundled default-skills directory. */
  defaultSkillsDir: string;
  /** The Hub's checkout of the project repo, when it has one. */
  repoDir?: string | null;
}

export interface PlaceholderResult {
  systemPrompt: string;
  skillFiles: RunnerSkillFile[];
}

/** Read one file for delivery, or null when it is not deliverable text. */
function readDeliverable(file: string, skillDir: string, maxBytes: number): Buffer | null {
  try {
    const real = fs.realpathSync(file);
    const dirReal = fs.realpathSync(skillDir);
    if (!isInside(real, dirReal)) return null;
    const st = fs.statSync(real);
    if (!st.isFile() || st.size > Math.min(RUNNER_SKILL_FILE_MAX_BYTES, maxBytes)) return null;
    const buf = fs.readFileSync(real);
    if (buf.includes(0)) return null;
    return buf;
  } catch {
    return null;
  }
}

/**
 * Hub side: rewrite the skill listing paths in a desktop-run turn's prompt to
 * placeholder roots and collect the files the laptop cannot have.
 */
export function placeholderRunnerSkillPaths(
  prompt: string,
  roots: HubSkillRoots,
): PlaceholderResult {
  const defaultDir = path.resolve(roots.defaultSkillsDir);
  const repoDir = roots.repoDir ? path.resolve(roots.repoDir) : null;
  const deliveredDirs = new Map<string, string>();
  const usedDelivered = new Set<string>();
  const files: RunnerSkillFile[] = [];
  const queued = new Set<string>();
  let totalBytes = 0;

  const deliveredDirFor = (skillDir: string): string => {
    const known = deliveredDirs.get(skillDir);
    if (known) return known;
    const base = safeSegment(path.basename(skillDir));
    let name = base;
    for (let i = 2; usedDelivered.has(name); i++) name = `${base}-${i}`;
    usedDelivered.add(name);
    deliveredDirs.set(skillDir, name);
    return name;
  };

  const deliver = (rel: string, abs: string, skillDir: string, executable: boolean) => {
    if (queued.has(rel)) return;
    queued.add(rel);
    if (files.length >= RUNNER_SKILL_FILES_MAX_COUNT) return;
    if (!isSafeRunnerSkillFilePath(rel)) return;
    const buf = readDeliverable(abs, skillDir, RUNNER_SKILL_FILES_MAX_TOTAL_BYTES - totalBytes);
    if (!buf) return;
    totalBytes += buf.length;
    files.push({
      path: rel,
      content: buf.toString('utf-8'),
      ...(executable ? { executable } : {}),
    });
  };

  /** Map a Hub path under `skillDir` to its placeholder path. */
  const placeholder = (abs: string, skillDir: string): string => {
    const resolved = path.resolve(abs);
    if (isInside(resolved, defaultDir)) {
      return `${runnerSkillRootToken('default')}/${toPosix(path.relative(defaultDir, resolved))}`;
    }
    if (repoDir && isInside(resolved, repoDir)) {
      return `${runnerSkillRootToken('worktree')}/${toPosix(path.relative(repoDir, resolved))}`;
    }
    const rel = `${deliveredDirFor(path.resolve(skillDir))}/${toPosix(path.relative(skillDir, resolved))}`;
    return `${runnerSkillRootToken('delivered')}/${rel}`;
  };

  const lines = prompt.split('\n');
  let section: Section = 'none';
  let scriptsDir: { hub: string; mapped: string; skillDir: string } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    section = nextSection(line, section);
    if (section === 'references') {
      const m = REFERENCE_LINE_RE.exec(line);
      if (!m) continue;
      const [, relRef, bytes, abs] = m;
      const suffix = `${path.sep}references${path.sep}${relRef!.split('/').join(path.sep)}`;
      if (!path.isAbsolute(abs!) || !abs!.endsWith(suffix)) continue;
      const skillDir = abs!.slice(0, -suffix.length);
      const mapped = placeholder(abs!, skillDir);
      lines[i] = `- references/${relRef} — ${bytes} bytes — \`${mapped}\``;
      const tm = TOKEN_PATH_RE.exec(mapped);
      if (tm?.[1] === 'delivered') deliver(tm[2]!, abs!, skillDir, false);
      if (tm?.[1] === 'worktree') {
        deliver(`${WORKTREE_FALLBACK_DIR}/${tm[2]}`, abs!, skillDir, false);
      }
    } else if (section === 'scripts-header') {
      const m = SCRIPTS_DIR_LINE_RE.exec(line);
      if (!m) continue;
      const abs = m[1]!;
      if (!path.isAbsolute(abs) || path.basename(abs) !== 'scripts') continue;
      const skillDir = path.dirname(abs);
      const mapped = placeholder(abs, skillDir);
      lines[i] = `Directory: \`${mapped}\``;
      scriptsDir = { hub: abs, mapped, skillDir };
      section = 'scripts';
    } else if (section === 'scripts' && scriptsDir) {
      const m = SCRIPT_ENTRY_RE.exec(line);
      if (!m) {
        if (line.trim() === '') section = 'none';
        continue;
      }
      const tm = TOKEN_PATH_RE.exec(scriptsDir.mapped);
      const hubScript = path.join(scriptsDir.hub, m[1]!);
      if (tm?.[1] === 'delivered') {
        deliver(`${tm[2]}/${m[1]}`, hubScript, scriptsDir.skillDir, !!m[2]);
      } else if (tm?.[1] === 'worktree') {
        deliver(
          `${WORKTREE_FALLBACK_DIR}/${tm[2]}/${m[1]}`,
          hubScript,
          scriptsDir.skillDir,
          !!m[2],
        );
      }
    }
  }
  return { systemPrompt: lines.join('\n'), skillFiles: files };
}

export interface LocalSkillRoots {
  /** This desktop app's bundled default-skills directory. */
  defaultSkillsDir: string;
  /** The session's folder on this machine (its worktree or linked folder). */
  worktree: string | null;
  /** Where this turn's delivered files were written, or null when none could be. */
  deliveredDir: string | null;
}

function under(root: string | null, rel: string): string | null {
  if (!root || !isSafeRunnerSkillFilePath(rel)) return null;
  const abs = path.resolve(root, ...rel.split('/'));
  return isInside(abs, path.resolve(root)) ? abs : null;
}

/** Local candidates for a placeholder path, best first. */
function localPaths(tokenPath: string, roots: LocalSkillRoots): string[] {
  const m = TOKEN_PATH_RE.exec(tokenPath);
  if (!m) return [];
  const rel = m[2]!;
  const candidates =
    m[1] === 'default'
      ? [under(roots.defaultSkillsDir, rel)]
      : m[1] === 'worktree'
        ? // The session's branch wins; the Hub's copy covers a skill it lacks.
          [under(roots.worktree, rel), under(roots.deliveredDir, `${WORKTREE_FALLBACK_DIR}/${rel}`)]
        : [under(roots.deliveredDir, rel)];
  return candidates.filter((c): c is string => c !== null);
}

function existsAs(abs: string | null, kind: 'file' | 'dir'): boolean {
  if (!abs) return false;
  try {
    const st = fs.statSync(abs);
    return kind === 'file' ? st.isFile() : st.isDirectory();
  } catch {
    return false;
  }
}

const UNAVAILABLE = 'Not available on this machine (the desktop app has a different copy):';

/**
 * Laptop side: replace the placeholder roots with local paths. Entries whose
 * file is missing here are dropped and named on one line after their list.
 * A prompt without placeholders comes back unchanged.
 */
export function resolveRunnerSkillPaths(prompt: string, roots: LocalSkillRoots): string {
  if (!prompt.includes(TOKEN_PREFIX)) return prompt;
  const lines = prompt.split('\n');
  const out: string[] = [];
  let section: Section = 'none';
  let missing: string[] = [];
  let scriptsDir: string | null = null;

  const flush = () => {
    if (missing.length > 0) out.push(`${UNAVAILABLE} ${missing.join(', ')}`);
    missing = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const next = nextSection(line, section);
    if (next !== section && section !== 'scripts-header') flush();
    section = next;
    if (section === 'references') {
      const m = REFERENCE_LINE_RE.exec(line);
      if (m && m[3]!.startsWith(TOKEN_PREFIX)) {
        const abs = localPaths(m[3]!, roots).find((c) => existsAs(c, 'file')) ?? null;
        if (abs) out.push(`- references/${m[1]} — ${m[2]} bytes — \`${abs}\``);
        else missing.push(`references/${m[1]}`);
        continue;
      }
      if (line.trim() === '') flush();
    } else if (section === 'scripts-header') {
      const m = SCRIPTS_DIR_LINE_RE.exec(line);
      if (m && m[1]!.startsWith(TOKEN_PREFIX)) {
        // One directory line covers every listed script, so pick the
        // candidate that has the most of them.
        const names: string[] = [];
        for (let j = i + 1; j < lines.length; j++) {
          const e = SCRIPT_ENTRY_RE.exec(lines[j]!);
          if (!e) break;
          names.push(e[1]!);
        }
        let best = 0;
        scriptsDir = null;
        for (const dir of localPaths(m[1]!, roots)) {
          if (!existsAs(dir, 'dir')) continue;
          const found = names.filter((n) => existsAs(path.join(dir, n), 'file')).length;
          if (scriptsDir === null || found > best) {
            scriptsDir = dir;
            best = found;
          }
        }
        section = 'scripts';
        if (scriptsDir) out.push(`Directory: \`${scriptsDir}\``);
        continue;
      }
    } else if (section === 'scripts') {
      const m = SCRIPT_ENTRY_RE.exec(line);
      if (m) {
        if (scriptsDir && existsAs(path.join(scriptsDir, m[1]!), 'file')) out.push(line);
        else missing.push(`scripts/${m[1]}`);
        continue;
      }
      flush();
      if (line.trim() === '') section = 'none';
    }
    out.push(line);
  }
  flush();
  return out.join('\n');
}

/**
 * Write the files the Hub delivered with a turn into `dir`, replacing what an
 * earlier turn left. Scripts keep their executable bit. Returns `dir`, or
 * null when nothing could be written.
 */
export function writeDeliveredSkillFiles(dir: string, files: RunnerSkillFile[]): string | null {
  fs.rmSync(dir, { recursive: true, force: true });
  if (files.length === 0) return null;
  let wrote = false;
  let total = 0;
  for (const file of files.slice(0, RUNNER_SKILL_FILES_MAX_COUNT)) {
    if (!isSafeRunnerSkillFilePath(file.path)) continue;
    const bytes = Buffer.byteLength(file.content, 'utf-8');
    if (bytes > RUNNER_SKILL_FILE_MAX_BYTES || total + bytes > RUNNER_SKILL_FILES_MAX_TOTAL_BYTES) {
      continue;
    }
    const abs = path.resolve(dir, ...file.path.split('/'));
    if (!isInside(abs, path.resolve(dir))) continue;
    fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 });
    fs.writeFileSync(abs, file.content, { mode: file.executable ? 0o700 : 0o600 });
    // writeFileSync's mode is masked by umask; set it outright.
    fs.chmodSync(abs, file.executable ? 0o700 : 0o600);
    total += bytes;
    wrote = true;
  }
  return wrote ? dir : null;
}

/** The per-session cache for delivered skill files, or null for an unsafe id. */
export function runnerSkillCacheDir(cacheRoot: string, sessionId: string): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(sessionId)) return null;
  return path.join(cacheRoot, sessionId);
}

export function removeRunnerSkillCache(cacheRoot: string, sessionId: string): void {
  const dir = runnerSkillCacheDir(cacheRoot, sessionId);
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
}
