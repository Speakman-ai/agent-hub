/**
 * Committed project rules: reads every rule a repo carries, from the Hub's own
 * `.agent-hub/rules/` and from the native files other engines already use
 * (`.cursor/rules`, `.claude/rules`, root `CLAUDE.md` and `AGENTS.md`), so a
 * repo needs no migration. Naming and the wire shape are documented in
 * `shared/utils/projectRules.ts`.
 *
 * Loading never throws. A rule whose frontmatter does not parse still loads,
 * with `parseError` set and mode `manual`, so a typo can never make a rule
 * always-on. Files outside the checkout (through a symlink) or over
 * `PROJECT_RULE_MAX_BYTES` are skipped and reported in `errors`.
 */
import { promises as fs, type Dirent } from 'fs';
import path from 'path';
import { parse as parseYaml } from 'yaml';
import {
  PROJECT_RULES_DIR,
  deriveRuleMode,
  type ProjectRule,
  type ProjectRuleLoadError,
  type ProjectRuleMode,
  type ProjectRuleSource,
  type ProjectRuleSummary,
} from '../shared/utils/projectRules.js';

export { PROJECT_RULES_DIR };
export type {
  ProjectRule,
  ProjectRuleLoadError,
  ProjectRuleMode,
  ProjectRuleSource,
  ProjectRuleSummary,
};

export const PROJECT_RULE_MAX_BYTES = 256 * 1024;
/** Stop walking after this many rule files; a rules dir is prose, not data. */
export const PROJECT_RULE_MAX_FILES = 500;

export interface ProjectRulesLoadResult {
  rules: ProjectRule[];
  errors: ProjectRuleLoadError[];
  /** Rule files counted toward `PROJECT_RULE_MAX_FILES` in the rule directories. */
  fileCount: number;
}

interface DirSource {
  source: ProjectRuleSource;
  dir: string;
  ext: string;
  prefix: string;
}

const DIR_SOURCES: DirSource[] = [
  { source: 'agent-hub', dir: PROJECT_RULES_DIR, ext: '.md', prefix: '' },
  { source: 'cursor', dir: '.cursor/rules', ext: '.mdc', prefix: 'cursor:' },
  { source: 'claude', dir: '.claude/rules', ext: '.md', prefix: 'claude:' },
];

const ROOT_SOURCES: Array<{ source: ProjectRuleSource; file: string }> = [
  { source: 'claude-md', file: 'CLAUDE.md' },
  { source: 'agents-md', file: 'AGENTS.md' },
];

export interface ParsedFrontmatter {
  description: string | null;
  globs: string[];
  alwaysApply: boolean;
  body: string;
  parseError: string | null;
}

/**
 * Splits a comma-separated glob list, ignoring commas inside `{}` so a brace
 * set such as `src/**\/*.{ts,tsx}` stays one glob.
 */
export function splitGlobList(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of value) {
    if (ch === '{') depth += 1;
    else if (ch === '}' && depth > 0) depth -= 1;
    if (ch === ',' && depth === 0) {
      out.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  out.push(current);
  return out.map((g) => g.trim()).filter(Boolean);
}

const GLOB_KEYS = new Set(['globs', 'paths']);

/**
 * Cursor writes globs unquoted (`globs: **\/*.ts`), which YAML reads as an
 * alias and rejects. Only used after a strict parse fails: quotes glob values
 * (inline or list items under `globs` / `paths`) that start with `*`, keeping
 * any trailing ` # comment`. Everything else is left for YAML to judge, so
 * other malformed frontmatter still fails.
 */
function quoteAliasLikeGlobs(yamlText: string): string {
  const quote = (value: string): string => {
    const comment = /\s+#.*$/.exec(value);
    const glob = comment ? value.slice(0, comment.index) : value;
    return JSON.stringify(glob) + (comment ? comment[0] : '');
  };
  let inGlobBlock = false;
  return yamlText
    .split('\n')
    .map((line) => {
      const keyMatch = /^([A-Za-z_][\w-]*)[ \t]*:[ \t]*(.*)$/.exec(line);
      if (keyMatch) {
        const key = keyMatch[1] as string;
        const rest = (keyMatch[2] as string).trimEnd();
        inGlobBlock = GLOB_KEYS.has(key) && (rest === '' || rest.startsWith('#'));
        if (GLOB_KEYS.has(key) && rest.startsWith('*')) return `${key}: ${quote(rest)}`;
        return line;
      }
      if (inGlobBlock) {
        const item = /^(\s*-[ \t]+)(.*)$/.exec(line);
        if (item) {
          const value = (item[2] as string).trimEnd();
          return value.startsWith('*') ? `${item[1]}${quote(value)}` : line;
        }
        if (line.trim() && !/^\s/.test(line)) inGlobBlock = false;
      }
      return line;
    })
    .join('\n');
}

function parseFrontmatterYaml(yamlText: string): unknown {
  try {
    return parseYaml(yamlText);
  } catch (strictError) {
    const patched = quoteAliasLikeGlobs(yamlText);
    if (patched === yamlText) throw strictError;
    try {
      return parseYaml(patched);
    } catch {
      throw strictError;
    }
  }
}

function globsFrom(value: unknown, key: string): string[] {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') return splitGlobList(value);
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const item of value) {
      if (typeof item !== 'string') throw new Error(`${key} must be a string or a list of strings`);
      out.push(...splitGlobList(item));
    }
    return out;
  }
  throw new Error(`${key} must be a string or a list of strings`);
}

/**
 * The YAML between the opening and closing `---` lines and the text after them.
 * `yamlText` is null when the text starts without frontmatter or never ends it;
 * `error` says so in the second case.
 */
export function splitFrontmatter(text: string): {
  yamlText: string | null;
  body: string;
  error: string | null;
} {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const opening = /^---[ \t]*\n/.exec(normalized);
  if (!opening) return { yamlText: null, body: normalized.trim(), error: null };
  const afterOpen = normalized.slice(opening[0].length);
  const closing = /^---[ \t]*$/m.exec(afterOpen);
  if (!closing) {
    return {
      yamlText: null,
      body: normalized.trim(),
      error: 'Frontmatter starts with --- but has no closing --- line',
    };
  }
  return {
    yamlText: afterOpen.slice(0, closing.index),
    body: afterOpen.slice(closing.index + closing[0].length).trim(),
    error: null,
  };
}

/** Parses Cursor/Claude-style frontmatter. Never throws. */
export function parseRuleFrontmatter(text: string): ParsedFrontmatter {
  const empty = { description: null, globs: [], alwaysApply: false };
  const { yamlText, body, error } = splitFrontmatter(text);
  if (yamlText === null) return { ...empty, body, parseError: error };
  try {
    const data: unknown = parseFrontmatterYaml(yamlText);
    if (data === null || data === undefined) return { ...empty, body, parseError: null };
    if (typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('Frontmatter must be a YAML mapping');
    }
    const fm = data as Record<string, unknown>;
    let description: string | null = null;
    if (fm.description !== undefined && fm.description !== null) {
      if (typeof fm.description !== 'string') throw new Error('description must be a string');
      description = fm.description.trim() || null;
    }
    const globs = [...globsFrom(fm.globs, 'globs'), ...globsFrom(fm.paths, 'paths')];
    let alwaysApply = false;
    if (fm.alwaysApply !== undefined && fm.alwaysApply !== null) {
      if (typeof fm.alwaysApply !== 'boolean') throw new Error('alwaysApply must be true or false');
      alwaysApply = fm.alwaysApply;
    }
    return { description, globs: [...new Set(globs)], alwaysApply, body, parseError: null };
  } catch (err) {
    const message = err instanceof Error ? err.message.split('\n')[0] : String(err);
    return { ...empty, body, parseError: `Invalid frontmatter: ${message}` };
  }
}

export function ruleMode(
  fm: Pick<ParsedFrontmatter, 'alwaysApply' | 'globs' | 'description'>,
): ProjectRuleMode {
  return deriveRuleMode(fm);
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

interface Ctx {
  realRoot: string;
  errors: ProjectRuleLoadError[];
  fileCount: number;
}

/** Resolves a path inside the checkout, reporting symlink escapes. */
async function containedRealpath(ctx: Ctx, abs: string, rel: string): Promise<string | null> {
  let real: string;
  try {
    real = await fs.realpath(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT')
      ctx.errors.push({ path: rel, message: `Cannot resolve: ${code ?? err}` });
    else if ((await fs.lstat(abs).catch(() => null))?.isSymbolicLink()) {
      ctx.errors.push({ path: rel, message: 'Broken symlink' });
    }
    return null;
  }
  if (!isInside(ctx.realRoot, real)) {
    ctx.errors.push({ path: rel, message: 'Skipped: symlink points outside the checkout' });
    return null;
  }
  return real;
}

async function readRuleFile(ctx: Ctx, real: string, rel: string): Promise<string | null> {
  try {
    const stat = await fs.stat(real);
    if (!stat.isFile()) return null;
    if (stat.size > PROJECT_RULE_MAX_BYTES) {
      ctx.errors.push({
        path: rel,
        message: `Skipped: ${stat.size} bytes is over the ${PROJECT_RULE_MAX_BYTES}-byte limit`,
      });
      return null;
    }
    return await fs.readFile(real, 'utf8');
  } catch (err) {
    ctx.errors.push({ path: rel, message: `Cannot read: ${(err as Error).message}` });
    return null;
  }
}

function buildRule(
  source: ProjectRuleSource,
  name: string,
  rel: string,
  text: string,
  frontmatter: boolean,
): ProjectRule {
  if (!frontmatter) {
    const body = text
      .replace(/^\uFEFF/, '')
      .replace(/\r\n/g, '\n')
      .trim();
    return {
      name,
      source,
      path: rel,
      description: null,
      globs: [],
      alwaysApply: true,
      mode: 'always',
      bytes: Buffer.byteLength(body, 'utf8'),
      parseError: null,
      body,
    };
  }
  const fm = parseRuleFrontmatter(text);
  return {
    name,
    source,
    path: rel,
    description: fm.description,
    globs: fm.globs,
    alwaysApply: fm.alwaysApply,
    mode: fm.parseError ? 'manual' : ruleMode(fm),
    bytes: Buffer.byteLength(fm.body, 'utf8'),
    parseError: fm.parseError,
    body: fm.body,
  };
}

async function walkSource(ctx: Ctx, checkoutRoot: string, src: DirSource): Promise<ProjectRule[]> {
  const rules: ProjectRule[] = [];
  const dirAbs = path.join(checkoutRoot, src.dir);
  const dirReal = await containedRealpath(ctx, dirAbs, src.dir);
  if (!dirReal) return rules;
  const visited = new Set<string>();

  const walk = async (realDir: string, relDir: string): Promise<void> => {
    if (visited.has(realDir)) return;
    visited.add(realDir);
    let entries: Dirent[];
    try {
      entries = await fs.readdir(realDir, { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOTDIR')
        ctx.errors.push({ path: relDir, message: `Cannot list: ${code ?? err}` });
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const relPath = `${relDir}/${entry.name}`;
      const abs = path.join(realDir, entry.name);
      let real = abs;
      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        const resolved = await containedRealpath(ctx, abs, relPath);
        if (!resolved) continue;
        const stat = await fs.stat(resolved).catch(() => null);
        if (!stat) continue;
        real = resolved;
        isDir = stat.isDirectory();
        isFile = stat.isFile();
      }
      if (isDir) {
        await walk(real, relPath);
        continue;
      }
      if (!isFile || !entry.name.endsWith(src.ext)) continue;
      if (ctx.fileCount >= PROJECT_RULE_MAX_FILES) {
        ctx.errors.push({
          path: relPath,
          message: `Skipped: more than ${PROJECT_RULE_MAX_FILES} rule files`,
        });
        continue;
      }
      ctx.fileCount += 1;
      const text = await readRuleFile(ctx, real, relPath);
      if (text === null) continue;
      const inDir = relPath.slice(src.dir.length + 1, -src.ext.length);
      rules.push(buildRule(src.source, `${src.prefix}${inDir}`, relPath, text, true));
    }
  };

  await walk(dirReal, src.dir);
  return rules;
}

/**
 * Loads every committed rule under `checkoutRoot`, ordered by source
 * (agent-hub, cursor, claude, CLAUDE.md, AGENTS.md) and then by path.
 */
export async function loadProjectRules(checkoutRoot: string): Promise<ProjectRulesLoadResult> {
  const errors: ProjectRuleLoadError[] = [];
  let realRoot: string;
  try {
    realRoot = await fs.realpath(checkoutRoot);
  } catch (err) {
    errors.push({ path: '.', message: `Checkout not readable: ${(err as Error).message}` });
    return { rules: [], errors, fileCount: 0 };
  }
  const ctx: Ctx = { realRoot, errors, fileCount: 0 };
  const found: ProjectRule[] = [];
  for (const src of DIR_SOURCES) {
    found.push(...(await walkSource(ctx, realRoot, src)));
  }
  for (const { source, file } of ROOT_SOURCES) {
    const real = await containedRealpath(ctx, path.join(realRoot, file), file);
    if (!real) continue;
    const text = await readRuleFile(ctx, real, file);
    if (text === null) continue;
    found.push(buildRule(source, file, file, text, false));
  }

  const byName = new Map<string, ProjectRule>();
  for (const rule of found) {
    const existing = byName.get(rule.name);
    if (existing) {
      errors.push({
        path: rule.path,
        message: `Skipped: rule name "${rule.name}" is already used by ${existing.path}`,
      });
      continue;
    }
    byName.set(rule.name, rule);
  }
  return { rules: [...byName.values()], errors, fileCount: ctx.fileCount };
}

export function summarizeRule(rule: ProjectRule): ProjectRuleSummary {
  const { body: _body, ...summary } = rule;
  return summary;
}
