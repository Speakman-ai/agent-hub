import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'fs';
import path from 'path';
import type { AppConfig } from './types.js';
import { resolveOneShotEngine, NoEnginesAvailableError } from './engine-resolver.js';
import { runOneShotPrompt } from './one-shot-spawn.js';
import type { RunSpendTarget } from './project-run-spend.js';
import { applyEngineScopedSpawnEnv } from './config.js';
import type { SupportedEngine } from './engine-availability.js';
import { summarizeCliError } from './cli-error-summary.js';
import {
  MEMORY_DEFAULT_SECTION,
  MEMORY_FILE,
  applyMemoryDeltas,
  formatEntriesForPrompt,
  memoryDeltasChanged,
  memoryProseBlocks,
  memoryStorePath,
  mutateMemory,
  parseMemoryDeltaResponse,
  previewMemoryEntries,
  readMemoryStore,
  recordInjectedMemoryEntries,
  resolveMaxRetireShare,
  selectMemoryEntries,
  stripMemoryEntryIds,
  formatProseForPrompt,
  type MemoryEntry,
  type MemoryEntrySource,
} from './memory-entries.js';

/**
 * Log a reconciliation failure concisely.
 *
 * Memory reconciliation is best-effort, so the raw multi-line CLI stderr
 * (256-color warnings, stack frames, gemini-cli's own `[object Object]`)
 * is never dumped. `NoEnginesAvailableError` keeps its distinct, ops-actionable
 * message; a transient quota/rate-limit 429 logs at `warn` (not `error`) since
 * there's nothing for the operator to fix; everything else logs a one-line
 * classified summary at `error`.
 */
function logReconcileFailure(label: string, err: unknown): void {
  if (err instanceof NoEnginesAvailableError) {
    console.error(`${label} No AI engine credentials available — skipping.`, err.message);
    return;
  }
  const engine = (err as { engine?: string } | undefined)?.engine;
  const { kind, message } = summarizeCliError((err as Error | undefined)?.message, engine);
  if (kind === 'rate_limit') {
    console.warn(`${label} Skipped — ${message}`);
    return;
  }
  console.error(`${label} Failed: ${message}`);
}

export function localDateStr(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function today(): string {
  return localDateStr();
}

function yesterday(): string {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return localDateStr(d);
}

/** Character budget for long-term memory in a prompt. */
export const MEMORY_CONTEXT_BUDGET = 2000;

/**
 * Options for {@link getMemoryContext}. `includeYesterday` is a per-turn
 * gate that callers (see `buildEnrichedPrompt`) flip off after the first
 * message in a session — yesterday's notes are useful for fresh context
 * but rarely informative on every follow-up turn, and skipping them on
 * follow-ups saves ~1.5 KB per turn.
 */
export interface GetMemoryContextOptions {
  includeYesterday?: boolean;
  /** The current turn's text; MEMORY.md entries are ranked by relevance to it. */
  query?: string;
  /** Records the injected entry ids for this session (see `getInjectedMemoryEntryIds`). */
  sessionId?: string;
  now?: Date;
}

/**
 * Long-term memory for a prompt: active MEMORY.md entries chosen by
 * relevance to the turn plus recency, within {@link MEMORY_CONTEXT_BUDGET}.
 * Read-only: entries are previewed from the file and store, never written.
 * A file with no bullets (or an unreadable store) falls back to its tail.
 */
function longTermMemoryBlock(
  workspace: string,
  memory: string,
  options: GetMemoryContextOptions,
): string {
  let entries: MemoryEntry[] = [];
  try {
    entries = previewMemoryEntries(memory, readMemoryStore(memoryStorePath(workspace)), {
      now: options.now,
    });
  } catch (err) {
    console.warn('[Memory] Falling back to MEMORY.md tail:', (err as Error).message);
  }
  const record = (ids: string[]) => {
    if (!options.sessionId || !ids.length) return;
    try {
      recordInjectedMemoryEntries(workspace, options.sessionId, ids, options.now);
    } catch (err) {
      console.warn('[Memory] Could not record injected entries:', (err as Error).message);
    }
  };
  const activeIds = entries.filter((e) => e.status === 'active').map((e) => e.id);

  // The whole file fits: show all of it, prose and tables included.
  const whole = stripMemoryEntryIds(memory);
  if (whole.trim().length <= MEMORY_CONTEXT_BUDGET) {
    if (!whole.trim()) return '';
    record(activeIds);
    return `## MEMORY.md (Long-term)\n${whole}`;
  }
  if (!activeIds.length) {
    return `## MEMORY.md (Long-term)\n...(truncated)\n${memory.slice(-MEMORY_CONTEXT_BUDGET)}`;
  }

  const selection = selectMemoryEntries(entries, options.query, {
    budget: MEMORY_CONTEXT_BUDGET,
    now: options.now,
    prose: memoryProseBlocks(memory),
  });
  if (!selection.text) return '';
  record(selection.entries.map((e) => e.id));
  const shown = selection.entries.length + selection.prose.length;
  const total = selection.totalActive + selection.totalProse;
  const note =
    shown < total
      ? `${shown} of ${total} items, picked by relevance to this turn; the rest are in MEMORY.md.\n`
      : '';
  return `## MEMORY.md (Long-term)\n${note}${selection.text}`;
}

export function getMemoryContext(
  workspace: string | undefined,
  options: GetMemoryContextOptions = {},
): string {
  if (!workspace) return '';

  const { includeYesterday = true } = options;
  const parts: string[] = [];

  const memoryPath = path.join(workspace, MEMORY_FILE);
  if (existsSync(memoryPath)) {
    try {
      const block = longTermMemoryBlock(workspace, readFileSync(memoryPath, 'utf-8'), options);
      if (block) parts.push(block);
    } catch {
      /* skip */
    }
  }

  const todayPath = path.join(workspace, 'memory', `${today()}.md`);
  if (existsSync(todayPath)) {
    try {
      let content = readFileSync(todayPath, 'utf-8');
      if (content.length > 3000) {
        content = '...(truncated)\n' + content.slice(-3000);
      }
      if (content.trim()) {
        parts.push(`## Today's Notes (${today()})\n${content}`);
      }
    } catch {
      /* skip */
    }
  }

  if (includeYesterday) {
    const yesterdayPath = path.join(workspace, 'memory', `${yesterday()}.md`);
    if (existsSync(yesterdayPath)) {
      try {
        let content = readFileSync(yesterdayPath, 'utf-8');
        if (content.length > 1500) {
          content = '...(truncated)\n' + content.slice(-1500);
        }
        if (content.trim()) {
          parts.push(`## Yesterday's Notes (${yesterday()})\n${content}`);
        }
      } catch {
        /* skip */
      }
    }
  }

  return parts.length > 0 ? parts.join('\n\n') : '';
}

export function appendDailyNote(workspace: string | undefined, entry: string): void {
  if (!workspace) return;

  const memoryDir = path.join(workspace, 'memory');
  mkdirSync(memoryDir, { recursive: true });

  const filePath = path.join(memoryDir, `${today()}.md`);
  const now = new Date();
  const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const formatted = `## ${time}\n${entry}\n\n`;

  try {
    let existing = '';
    if (existsSync(filePath)) {
      existing = readFileSync(filePath, 'utf-8');
    }
    writeFileSync(filePath, existing + formatted, 'utf-8');
  } catch (err) {
    console.error('Failed to append daily note:', (err as Error).message);
  }
}

/**
 * Save MEMORY.md as edited by a person. The content is reconciled into the
 * entry store (new bullets imported, edits adopted, removed bullets retired)
 * and written back with entry ids on its bullets.
 */
export function updateMemory(workspace: string | undefined, content: string): void {
  if (!workspace) return;
  try {
    mutateMemory(workspace, () => undefined, { fileContent: content });
  } catch (err) {
    console.error('Failed to update MEMORY.md:', (err as Error).message);
  }
}

interface DailyNote {
  date: string;
  content: string;
}

interface MemoryData {
  memory: string;
  dailyNotes: DailyNote[];
}

export { getInjectedMemoryEntryIds } from './memory-entries.js';

export function getMemoryData(workspace: string | undefined): MemoryData {
  if (!workspace) return { memory: '', dailyNotes: [] };

  let memory = '';
  const memoryPath = path.join(workspace, 'MEMORY.md');
  if (existsSync(memoryPath)) {
    try {
      memory = readFileSync(memoryPath, 'utf-8');
    } catch {
      /* skip */
    }
  }

  const dailyNotes: DailyNote[] = [];
  const memoryDir = path.join(workspace, 'memory');
  if (existsSync(memoryDir)) {
    try {
      const files = readdirSync(memoryDir)
        .filter((f) => f.endsWith('.md'))
        .sort()
        .reverse()
        .slice(0, 14);
      for (const file of files) {
        try {
          const content = readFileSync(path.join(memoryDir, file), 'utf-8');
          dailyNotes.push({ date: file.replace('.md', ''), content });
        } catch {
          /* skip */
        }
      }
    } catch {
      /* skip */
    }
  }

  return { memory, dailyNotes };
}

// Memory Reconciliation

let reconcileLock: Promise<unknown> = Promise.resolve();

function withReconcileLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = reconcileLock.then(fn, fn);
  reconcileLock = next.catch(() => {});
  return next;
}

/**
 * Options accepted by the memory reconciliation paths.
 *
 * Historically this carried `{claudeBin, spawnEnv, cwd}` and shelled out
 * directly to Claude. The reconciliation flow now goes through the
 * shared one-shot prompt resolver so memory writes survive a missing
 * Claude install — Cursor/Codex/Gemini are all valid drivers when
 * Claude is unavailable.
 */
export interface MemoryRunOptions {
  /**
   * Whole AppConfig — needed by the resolver to read every engine's
   * binary path / api-key. Callers always have this in scope.
   */
  cfg: AppConfig;
  spawnEnv: NodeJS.ProcessEnv;
  cwd?: string;
  timeoutMs?: number;
  /**
   * Caller's preferred engine. Defaults to `claude-code` to preserve
   * the historical behaviour for users who do have Claude set up; the
   * resolver falls back to any other authed engine when it's not.
   */
  preferredEngine?: SupportedEngine | null;
  /**
   * Acting user whose per-account credentials gate Claude / Cursor / Codex
   * availability for this run. Strictly per-account — when absent (scheduled
   * sync with no human in-context), only the host-global Gemini can resolve.
   */
  spawnOwnerUserId?: string | null;
  /** The project whose memory this is, for the spend ledger. */
  spend?: RunSpendTarget;
}

/**
 * Run a one-shot prompt for the memory reconciliation flow.
 *
 * Trust assumptions for `--permission-mode bypassPermissions` (Claude path):
 * - MEMORY.md content is written by our own reconciliation logic or the project owner.
 * - Session summaries are generated by our own summarizeTranscript function.
 * - Wiki pages are authored by authenticated project collaborators.
 * If any of these trust boundaries change (e.g. user-submitted wiki content),
 * this should be revisited — consider using a restricted permission mode
 * or sanitizing inputs before passing them as prompts.
 */
async function runMemoryPrompt(
  prompt: string,
  systemPrompt: string | undefined,
  {
    cfg,
    spawnEnv,
    cwd,
    timeoutMs = 3 * 60 * 1000,
    preferredEngine,
    spawnOwnerUserId,
    spend,
  }: MemoryRunOptions,
): Promise<string> {
  const resolved = await resolveOneShotEngine(cfg, {
    preferred: preferredEngine ?? 'claude-code',
    userId: spawnOwnerUserId ?? null,
  });
  if (resolved.fallbackUsed) {
    console.warn(
      `[Memory Reconciliation] Preferred engine "${preferredEngine ?? 'claude-code'}" unavailable (${resolved.fallbackFromReason}); using "${resolved.engine}".`,
    );
  }
  return runOneShotPrompt(
    {
      engine: resolved.engine,
      model: resolved.model,
      prompt,
      systemPrompt,
      cwd: cwd || process.env.HOME || '/tmp',
      timeoutMs,
      env: applyEngineScopedSpawnEnv(spawnEnv, cfg, resolved.engine),
      spend,
    },
    cfg,
  );
}

const DELTA_FORMAT_RULES = [
  'Memory is a list of entries, each with an id like mem-1a2b3c4d. You never rewrite it.',
  'Reply with ONLY a JSON object: {"deltas":[...]}. Each delta is one of:',
  '- {"op":"add","text":"<one concise fact>","section":"<existing section heading>"} for an important fact that is missing',
  '- {"op":"update","id":"<entry id>","text":"<corrected fact>"} when an entry is partly wrong or outdated',
  '- {"op":"retire","id":"<entry id>","reason":"<why it no longer holds>"} when an entry is no longer true or was superseded',
  '- {"op":"confirm","id":"<entry id>"} when the input shows an entry is still true',
  'Rules:',
  '- Use only ids from the list. Never invent an id.',
  '- Keep the list short: change only what you are confident about. Most replies need few or no deltas.',
  `- Put an added fact under one of the listed sections; "${MEMORY_DEFAULT_SECTION}" is used when you omit it.`,
  '- Retire only facts the input shows are wrong; a large batch of retires is refused.',
  '- If nothing needs changing, reply {"deltas":[]}.',
].join('\n');

interface DeltaReconcileArgs {
  label: string;
  source: Exclude<MemoryEntrySource, 'file'>;
  sourceRef: string | null;
  systemIntro: string[];
  buildPrompt: (entriesList: string, sections: string, prose: string) => string;
  noteOnChange: string;
  runOpts: MemoryRunOptions;
}

/**
 * Shared delta flow for both reconcile paths: snapshot the entries (this is
 * also where an existing MEMORY.md is migrated into entries), ask the model
 * for deltas, validate them, then apply them to the store as it is at that
 * moment. Malformed output applies nothing; there is no rewrite fallback.
 */
async function reconcileWithDeltas(workspace: string, args: DeltaReconcileArgs): Promise<void> {
  const memoryPath = path.join(workspace, MEMORY_FILE);
  if (!existsSync(memoryPath)) return;
  let currentMemory: string;
  try {
    currentMemory = readFileSync(memoryPath, 'utf-8');
  } catch {
    return;
  }
  if (!currentMemory.trim()) return;

  let active: MemoryEntry[];
  try {
    active = mutateMemory(workspace, (store) => store.entries.filter((e) => e.status === 'active'));
  } catch (err) {
    console.error(`${args.label} Skipped: ${(err as Error).message}`);
    return;
  }
  const sections = [...new Set(active.map((e) => e.subsection).filter(Boolean))].join(', ');
  const systemPrompt = [...args.systemIntro, '', DELTA_FORMAT_RULES].join('\n');
  const proseText = formatProseForPrompt(currentMemory);
  const prose = proseText
    ? `## Other MEMORY.md content (hand-written prose and tables; context only, deltas cannot change it)\n${proseText}\n\n`
    : '';
  const prompt = args.buildPrompt(formatEntriesForPrompt(active), sections || '(none yet)', prose);

  let reply: string;
  try {
    reply = await runMemoryPrompt(prompt, systemPrompt, args.runOpts);
  } catch (err) {
    logReconcileFailure(args.label, err);
    return;
  }

  const parsed = parseMemoryDeltaResponse(reply);
  if (!parsed.ok) {
    console.warn(`${args.label} Skipping: model reply was not valid deltas (${parsed.error}).`);
    return;
  }
  if (!parsed.deltas.length) {
    console.log(`${args.label} No changes needed.`);
    return;
  }

  try {
    const outcome = mutateMemory(
      workspace,
      (store) =>
        applyMemoryDeltas(store, parsed.deltas, {
          source: args.source,
          sourceRef: args.sourceRef,
          maxRetireShare: resolveMaxRetireShare(args.runOpts.cfg?.memoryMaxRetireShare),
          seenText: new Map(active.map((e) => [e.id, e.text])),
        }),
      { shouldCommit: memoryDeltasChanged },
    );
    if (outcome.refused) {
      console.warn(`${args.label} Refused all deltas: ${outcome.refused}.`);
      return;
    }
    for (const r of outcome.rejected) {
      console.warn(`${args.label} Rejected ${r.delta.op} delta: ${r.reason}.`);
    }
    if (!memoryDeltasChanged(outcome)) return;
    const counts = [
      outcome.added.length && `${outcome.added.length} added`,
      outcome.updated.length && `${outcome.updated.length} updated`,
      outcome.retired.length && `${outcome.retired.length} retired`,
      outcome.confirmed.length && `${outcome.confirmed.length} confirmed`,
    ]
      .filter(Boolean)
      .join(', ');
    if (outcome.added.length + outcome.updated.length + outcome.retired.length > 0) {
      appendDailyNote(workspace, `${args.noteOnChange} (${counts}).`);
    }
    console.log(`${args.label} MEMORY.md entries: ${counts}.`);
  } catch (err) {
    console.error(`${args.label} Failed to apply deltas: ${(err as Error).message}`);
  }
}

export function reconcileMemoryAfterSession(
  workspace: string | undefined,
  sessionSummary: string,
  opts: MemoryRunOptions & { sessionId?: string | null },
): Promise<void> {
  if (!workspace || !sessionSummary) return Promise.resolve();

  return withReconcileLock(() =>
    reconcileWithDeltas(workspace, {
      label: '[Memory Reconciliation]',
      source: 'session',
      sourceRef: opts.sessionId ?? null,
      systemIntro: [
        "You maintain a project's long-term memory. You receive its current entries and a summary of a session that just finished.",
        'Check whether the summary reveals FACTS that contradict the entries or are missing from them.',
        'Do NOT add session-specific details, progress notes or timestamps; those belong in daily notes.',
      ],
      buildPrompt: (entriesList, sections, prose) =>
        [
          '## Current memory entries',
          entriesList,
          '',
          `Sections: ${sections}`,
          '',
          prose,
          '## Session Summary (just completed)',
          '```',
          sessionSummary,
          '```',
          '',
          'Propose deltas for the memory. Follow your instructions exactly.',
        ].join('\n'),
      noteOnChange: '**Memory Reconciliation**: MEMORY.md entries changed from session findings',
      runOpts: opts,
    }),
  );
}

interface WikiPageInput {
  title: string;
  content: string;
  category: string;
}

export function reconcileMemoryFromWiki(
  workspace: string | undefined,
  wikiPages: WikiPageInput[] | undefined,
  opts: MemoryRunOptions,
): Promise<void> {
  if (!workspace || !wikiPages?.length) return Promise.resolve();

  const wikiDigest = wikiPages
    .map((p) => {
      const truncated =
        p.content.length > 800 ? p.content.substring(0, 800) + '...(truncated)' : p.content;
      return `### ${p.title} (${p.category})\n${truncated}`;
    })
    .join('\n\n');
  const cappedDigest =
    wikiDigest.length > 15000
      ? wikiDigest.substring(0, 15000) + '\n\n...(remaining pages truncated)'
      : wikiDigest;

  return withReconcileLock(() =>
    reconcileWithDeltas(workspace, {
      label: '[Wiki→Memory Sync]',
      source: 'wiki',
      sourceRef: null,
      systemIntro: [
        "You maintain a project's long-term memory. You receive its current entries and a digest of the project wiki.",
        'The wiki is the authoritative source of truth. Fix entries the wiki shows are wrong or outdated, and add important architectural facts that are missing.',
        'Do NOT copy wiki content verbatim; each entry is one concise fact. Do not touch session logs or unresolved items.',
      ],
      buildPrompt: (entriesList, sections, prose) =>
        [
          '## Current memory entries',
          entriesList,
          '',
          `Sections: ${sections}`,
          '',
          prose,
          '## Wiki Pages (source of truth)',
          cappedDigest,
          '',
          'Propose deltas for the memory. Follow your instructions exactly.',
        ].join('\n'),
      noteOnChange: '**Wiki→Memory Sync**: MEMORY.md entries reconciled against project wiki',
      runOpts: { ...opts, timeoutMs: 5 * 60 * 1000 },
    }),
  );
}
