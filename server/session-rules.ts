/**
 * Gathers what `resolveSessionRules` needs for one turn: the checkout's
 * committed rules (cached), the session owner's personal rules, files changed
 * in the worktree, and paths named in the user message and linked card.
 */
import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import path from 'path';
import { promisify } from 'util';
import type { ProjectRule } from '../shared/utils/projectRules.js';
import { loadProjectRules, type ProjectRulesLoadResult } from './project-rules.js';
import {
  formatSessionRules,
  resolveSessionRules,
  type ResolvedSessionRules,
} from './rules-resolver.js';
import { CURSOR_HUB_RULE_MARKER } from './spawn-prompt-payload.js';
import { listPersonalRulesForSession } from './user-rules.js';
import { locateChatMarkdownCode } from './hub-chat-markdown.js';
import { decodeRuleRefId, parseHubChatRefTokens } from '../shared/utils/hubChatRefTokens.js';

const execFileP = promisify(execFile);

const GIT_TIMEOUT_MS = 5_000;
const GIT_MAX_BUFFER = 1024 * 1024;
/** Changed files considered for glob matching; a huge diff is cut here. */
export const MAX_CHANGED_FILES = 2_000;
/** Path-looking tokens checked against the checkout per text. */
const MAX_PATH_CANDIDATES = 50;
/** A cached load is reused for at most this long, even if nothing looks changed. */
const RULES_CACHE_TTL_MS = 60_000;

// ── Committed rules cache ───────────────────────────────────────────────

interface CacheEntry {
  signature: string;
  watched: string[];
  loadedAt: number;
  result: ProjectRulesLoadResult;
}

const rulesCache = new Map<string, CacheEntry>();

const RULE_ROOTS = ['.agent-hub/rules', '.cursor/rules', '.claude/rules', 'CLAUDE.md', 'AGENTS.md'];

async function signatureOf(root: string, watched: string[]): Promise<string> {
  const parts = await Promise.all(
    watched.map(async (rel) => {
      const st = await fs.stat(path.join(root, rel)).catch(() => null);
      return st ? `${rel}:${st.mtimeMs}:${st.size}` : `${rel}:-`;
    }),
  );
  return parts.join('|');
}

const RULE_DIRS = ['.agent-hub/rules', '.cursor/rules', '.claude/rules'];
/** Directories watched per checkout; a rules tree is prose, not a deep hierarchy. */
const MAX_WATCHED_DIRS = 500;

/**
 * Every directory under the rule roots, found by walking them (symlinks are
 * not followed). A directory's mtime moves when an entry is added, removed or
 * renamed in it, so watching all of them, not only those that already hold a
 * rule, catches a rule created in any existing folder; a new folder moves its
 * parent's mtime.
 */
async function ruleDirectories(root: string): Promise<string[]> {
  const out: string[] = [];
  const queue = [...RULE_DIRS];
  while (queue.length > 0 && out.length < MAX_WATCHED_DIRS) {
    const rel = queue.shift()!;
    const entries = await fs
      .readdir(path.join(root, rel), { withFileTypes: true })
      .catch(() => null);
    if (!entries) continue;
    out.push(rel);
    for (const e of entries) {
      if (e.isDirectory()) queue.push(`${rel}/${e.name}`);
    }
  }
  return out;
}

/**
 * Paths whose mtime reveals a change: the rule roots and root files, every
 * directory under the roots, and every loaded rule file (an edit in place
 * moves only the file's own mtime).
 */
async function watchedPaths(root: string, result: ProjectRulesLoadResult): Promise<string[]> {
  const set = new Set<string>(RULE_ROOTS);
  for (const dir of await ruleDirectories(root)) set.add(dir);
  for (const rule of result.rules) {
    if (rule.path) set.add(rule.path);
  }
  return [...set].sort();
}

/** `loadProjectRules` with a per-checkout cache validated by file mtimes. */
export async function loadProjectRulesCached(
  checkoutRoot: string,
  now: number = Date.now(),
): Promise<ProjectRulesLoadResult> {
  const cached = rulesCache.get(checkoutRoot);
  if (cached && now - cached.loadedAt < RULES_CACHE_TTL_MS) {
    if ((await signatureOf(checkoutRoot, cached.watched)) === cached.signature) {
      return cached.result;
    }
  }
  const result = await loadProjectRules(checkoutRoot);
  const watched = await watchedPaths(checkoutRoot, result);
  rulesCache.set(checkoutRoot, {
    signature: await signatureOf(checkoutRoot, watched),
    watched,
    loadedAt: now,
    result,
  });
  return result;
}

export function clearProjectRulesCache(): void {
  rulesCache.clear();
}

// ── Inputs for glob matching ────────────────────────────────────────────

async function git(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileP('git', args, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
    });
    return stdout;
  } catch {
    return null;
  }
}

function nulSeparated(out: string | null): string[] {
  return (out ?? '').split('\0').filter((f) => f.length > 0);
}

/**
 * Files changed in the worktree against where it forked from `baseBranch`:
 * committed and uncommitted edits plus untracked files. Without a base it
 * falls back to uncommitted changes only. Never throws.
 */
export async function listChangedFiles(
  worktree: string,
  baseBranch: string | null,
): Promise<string[]> {
  let mergeBase: string | null = null;
  if (baseBranch) {
    for (const ref of [`origin/${baseBranch}`, baseBranch]) {
      const out = (await git(worktree, ['merge-base', 'HEAD', ref]))?.trim();
      if (out) {
        mergeBase = out;
        break;
      }
    }
  }
  // -z: NUL-separated and unquoted, so non-ASCII or odd names come back as-is.
  const [diff, untracked] = await Promise.all([
    git(worktree, ['diff', '-z', '--name-only', mergeBase ?? 'HEAD', '--']),
    git(worktree, ['ls-files', '-z', '--others', '--exclude-standard']),
  ]);
  const out = new Set<string>();
  for (const f of [...nulSeparated(diff), ...nulSeparated(untracked)]) {
    if (out.size >= MAX_CHANGED_FILES) break;
    out.add(f);
  }
  return [...out];
}

/** Tokens in free text that look like repo-relative file paths. */
export function pathCandidates(text: string): string[] {
  const out = new Set<string>();
  for (const raw of text.split(/[\s`'"()[\]<>{}]+/)) {
    let token = raw.replace(/[.,;:!?]+$/, '').replace(/:\d+(?::\d+)?$/, '');
    token = token.replace(/^\.\/+/, '');
    if (!token || token.length > 300) continue;
    if (token.includes('://') || token.startsWith('/') || token.startsWith('@')) continue;
    if (token.split('/').includes('..')) continue;
    if (!token.includes('/') && !/\.[A-Za-z0-9]{1,10}$/.test(token)) continue;
    out.add(token);
    if (out.size >= MAX_PATH_CANDIDATES) break;
  }
  return [...out];
}

/**
 * The path candidates in `text` that name an existing file inside
 * `checkoutRoot`. Only real files count, so prose never matches a glob by
 * accident.
 */
export async function existingRepoPaths(checkoutRoot: string, text: string): Promise<string[]> {
  if (!text || !checkoutRoot) return [];
  const root = path.resolve(checkoutRoot);
  const found = await Promise.all(
    pathCandidates(text).map(async (rel) => {
      const abs = path.resolve(root, rel);
      if (!abs.startsWith(root + path.sep)) return null;
      const st = await fs.stat(abs).catch(() => null);
      return st?.isFile() ? path.relative(root, abs).split(path.sep).join('/') : null;
    }),
  );
  return found.filter((p): p is string => p !== null);
}

/**
 * Rules the user named in the message, in order: a picked rule's token
 * `@[name](rule:name)` or a typed `@name`. Unknown names are ignored.
 */
export function manualRuleNames(text: string, known: Iterable<string>): string[] {
  const names = new Set(known);
  const hits: { at: number; name: string }[] = [];
  if (text.includes('(rule:')) {
    for (const t of parseHubChatRefTokens(text, locateChatMarkdownCode)) {
      if (t.kind === 'rule') hits.push({ at: t.index, name: decodeRuleRefId(t.targetId) });
    }
  }
  for (const m of text.matchAll(/(?:^|[\s(])@([A-Za-z0-9_][A-Za-z0-9_.:/-]*)/g)) {
    hits.push({ at: m.index ?? 0, name: m[1].replace(/[.,;:!?]+$/, '') });
  }
  const out: string[] = [];
  for (const { name } of hits.sort((a, b) => a.at - b.at)) {
    if (names.has(name) && !out.includes(name)) out.push(name);
  }
  return out;
}

// ── One call per turn ───────────────────────────────────────────────────

export interface SessionRulesInput {
  projectId: string;
  engine: string;
  /** Session worktree, or the project checkout when there is none. */
  checkoutRoot: string;
  /** True when `checkoutRoot` is the session's own worktree (diff is read only then). */
  isWorktree: boolean;
  baseBranch: string | null;
  /** The session's `owner_user_id`; never the viewer. Null means no personal rules. */
  ownerUserId: string | null;
  userMessage: string;
  cardDescription: string | null;
  /**
   * The owner's personal rules when the caller already has them (a desktop
   * runner gets them from its Hub); otherwise they are read for `ownerUserId`.
   */
  personalRules?: ProjectRule[];
}

export interface SessionRules {
  resolved: ResolvedSessionRules;
  /** Prompt sections to append; '' when no rule applies. */
  prompt: string;
  /**
   * The same rules for a prompt that runs where the `rule` action cannot load
   * them (a desktop runner that does not resolve rules itself): indexed
   * personal rules are inlined and committed ones point at their file.
   */
  selfContainedPrompt: string;
  /** The personal rules considered, so a desktop turn can hand them to its runner. */
  personalRules: ProjectRule[];
}

const warnedSessions = new Set<string>();

/** Resolves and formats the rules for one turn. Never throws. */
export async function buildSessionRules(
  input: SessionRulesInput,
  sessionId?: string,
): Promise<SessionRules> {
  const root = input.checkoutRoot;
  const loaded = root
    ? await loadProjectRulesCached(root)
    : { rules: [], errors: [], fileCount: 0 };
  // The Hub's own per-session Cursor rule is the prompt itself; never feed it back in.
  const projectRules = loaded.rules.filter((r) => !r.body.includes(CURSOR_HUB_RULE_MARKER));

  let personalRules: ProjectRule[] = input.personalRules ?? [];
  if (!input.personalRules && input.ownerUserId) {
    try {
      personalRules = listPersonalRulesForSession(input.ownerUserId, input.projectId);
    } catch (err) {
      console.warn('[rules] Failed to read personal rules:', (err as Error).message);
    }
  }

  const [changedFiles, messagePaths, cardPaths] = await Promise.all([
    root && input.isWorktree ? listChangedFiles(root, input.baseBranch) : Promise.resolve([]),
    existingRepoPaths(root, input.userMessage),
    existingRepoPaths(root, input.cardDescription ?? ''),
  ]);
  const manualNames = manualRuleNames(input.userMessage, [
    ...projectRules.map((r) => r.name),
    ...personalRules.map((r) => r.name),
  ]);

  const resolveInput = {
    projectRules,
    personalRules,
    engine: input.engine,
    changedFiles,
    messagePaths,
    cardPaths,
    manualNames,
  };
  const resolved = resolveSessionRules(resolveInput);
  if (resolved.warnings.length > 0 && (!sessionId || !warnedSessions.has(sessionId))) {
    if (sessionId) warnedSessions.add(sessionId);
    for (const w of resolved.warnings) {
      console.warn(`[rules] ${sessionId ? `session ${sessionId}: ` : ''}${w}`);
    }
  }
  return {
    resolved,
    prompt: formatSessionRules(resolved),
    selfContainedPrompt: formatSessionRules(
      resolveSessionRules({ ...resolveInput, onDemand: false }),
      { onDemand: false },
    ),
    personalRules,
  };
}

export {
  extractRulesSections,
  fillSessionRulesPlaceholder,
  RULES_END_MARKER,
  RULES_START_MARKER,
  SESSION_RULES_PLACEHOLDER,
} from './rules-resolver.js';

// ── `rule` ReAct action ─────────────────────────────────────────────────

export interface RuleReactInput {
  name: string;
  projectId: string | null;
  checkoutRoot: string | null;
  /** The session's owner; only their personal rules can be loaded. */
  ownerUserId: string | null;
  /** The owner's personal rules when the caller has them (desktop runner); skips the DB. */
  personalRules?: ProjectRule[];
  /** UTF-8 byte offset into the body to continue from (a paged read). */
  offset?: number;
  /** Most body bytes this step may return; the rest is paged, never dropped. */
  maxBytes?: number;
}

/** Body bytes one `rule` step returns at most; longer rules are paged. */
export const RULE_REACT_PAGE_BYTES = 32 * 1024;

export interface RuleReactResult {
  markdown: string;
  hostExit: number;
  hostDetail: string;
  /** The rule loaded and the body bytes this step returned; absent when nothing loaded. */
  loaded?: { name: string; source: ProjectRule['source']; path: string; bytes: number };
}

/**
 * Loads one rule by name for the `{"tool":"rule","name":"..."}` action: a
 * committed rule from the session's checkout, or one of the session owner's
 * personal rules (`personal:<name>`).
 */
export async function runRuleReactStep(input: RuleReactInput): Promise<RuleReactResult> {
  const name = input.name.trim().replace(/^@/, '');
  const candidates: ProjectRule[] = [];
  if (input.checkoutRoot) {
    const loaded = await loadProjectRulesCached(input.checkoutRoot);
    candidates.push(...loaded.rules.filter((r) => !r.body.includes(CURSOR_HUB_RULE_MARKER)));
  }
  if (input.personalRules) {
    candidates.push(...input.personalRules.filter((r) => r.source === 'personal'));
  } else if (input.ownerUserId && input.projectId) {
    try {
      candidates.push(...listPersonalRulesForSession(input.ownerUserId, input.projectId));
    } catch (err) {
      console.warn('[rules] Failed to read personal rules:', (err as Error).message);
    }
  }
  const rule = candidates.find((r) => r.name === name);
  if (!rule) {
    const known = candidates.map((r) => `\`${r.name}\``).join(', ') || '(none)';
    return {
      markdown: `## Rule: ${name}\nNo rule named \`${name}\`. Rules this session can load: ${known}.`,
      hostExit: 2,
      hostDetail: 'not_found',
    };
  }
  const where = rule.path ? ` (\`${rule.path}\`)` : '';
  const globs = rule.globs.length
    ? `\nApplies to: ${rule.globs.map((g) => `\`${g}\``).join(', ')}`
    : '';
  const body = Buffer.from(rule.body.trim(), 'utf8');
  const offset = Math.max(0, Math.floor(input.offset ?? 0));
  const page = Math.max(0, Math.min(RULE_REACT_PAGE_BYTES, Math.floor(input.maxBytes ?? Infinity)));
  const continueWith = (from: number) =>
    `{"tool":"rule","name":${JSON.stringify(rule.name)},"offset":${from}}`;
  if (offset >= body.length && body.length > 0) {
    return {
      markdown: `## Rule: ${rule.name}${where}\nOffset ${offset} is past the end (${body.length} bytes).`,
      hostExit: 2,
      hostDetail: 'offset_past_end',
    };
  }
  if (page < 1024) {
    // This batch already filled the context the next turn can carry.
    return {
      markdown: `## Rule: ${rule.name}${where}\nNot loaded: this batch of actions reached its context limit. Load it on its own with ${continueWith(offset)}.`,
      hostExit: 2,
      hostDetail: 'batch_full',
    };
  }
  let end = Math.min(body.length, offset + page);
  // Never split a UTF-8 character: back up to a lead byte.
  while (end < body.length && end > offset && (body[end] & 0xc0) === 0x80) end -= 1;
  const text = body.subarray(offset, end).toString('utf8');
  const part = offset > 0 || end < body.length ? `\nBytes ${offset}-${end} of ${body.length}.` : '';
  const more =
    end < body.length ? `\n\n[Rule continues: load the rest with ${continueWith(end)}.]` : '';
  return {
    markdown: `## Rule: ${rule.name}${where}${globs}${part}\n${text}${more}`,
    hostExit: 0,
    hostDetail: end < body.length ? `${rule.name} (partial)` : rule.name,
    loaded: { name: rule.name, source: rule.source, path: rule.path, bytes: end - offset },
  };
}

// ── Rules on resumed turns ──────────────────────────────────────────────

/**
 * Engines that keep the Hub prompt from the first turn in their own session
 * store and get only the user message on resumed turns (Codex, Muse). Rules
 * can change between turns (a glob starts matching, an `@name`, an edited
 * rule), so those turns carry the rules again, but only when they changed
 * since the conversation last received them.
 */
const deliveredRules = new Map<string, string>();
const DELIVERED_RULES_MAX = 2_000;

/** Records the rule text an engine conversation just received in full. */
export function noteRulesDelivered(sessionId: string, rulesPrompt: string): void {
  deliveredRules.delete(sessionId);
  deliveredRules.set(sessionId, rulesPrompt);
  if (deliveredRules.size > DELIVERED_RULES_MAX) {
    const oldest = deliveredRules.keys().next().value;
    if (oldest !== undefined) deliveredRules.delete(oldest);
  }
}

/**
 * Text to put ahead of the user message on a resumed turn: '' when the rules
 * match what the conversation already has, otherwise the current rule
 * sections, marked as replacing the earlier ones. Records nothing: call
 * `noteRulesDelivered` once the engine has actually taken the turn, so a
 * launch that fails leaves the old record and the next turn tries again.
 * With nothing on record (after a restart or eviction) the current rules,
 * or their withdrawal, are sent once.
 */
export function rulesUpdateForResumedTurn(sessionId: string, rulesPrompt: string): string {
  if (deliveredRules.get(sessionId) === rulesPrompt) return '';
  if (!rulesPrompt.trim()) {
    // Also sent when nothing is on record (restart, eviction): the
    // conversation may still hold rules from an earlier turn.
    return '[Agent Hub: no project or personal rules apply to this turn any more; the rules given earlier in this conversation no longer apply.]\n\n';
  }
  return `[Agent Hub: the rules for this turn changed. These sections replace the Project rules, Personal rules and Rules index given earlier in this conversation.]${rulesPrompt}\n\n---\n\n`;
}

export function clearDeliveredRules(): void {
  deliveredRules.clear();
}
