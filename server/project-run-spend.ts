/**
 * Records in the spend ledger what a CLI run made for a project outside a
 * session's turns cost: one-shot prompts (`one-shot-spawn.ts`), turn summaries
 * (`routes/sessions.ts`), Slack replies (`slack.ts`) and Design Studio turns.
 * Session runs create their own recorder (`spend-ledger.ts`).
 *
 * Only a run whose caller names the project is recorded. Calls that belong to
 * no project (a user's own mail, channel digests, voice notes, the check of a
 * folder that is not a project yet) are left out, and no project is guessed
 * from the working directory. A run is not tied to an epic either, so per-epic
 * totals leave out turn summaries.
 *
 * What each CLI reports:
 *   - Claude Code: cost and tokens;
 *   - Grok: tokens, and a cost when the server sent a complete one;
 *   - Codex, Cursor: tokens (Codex Slack replies are the exception, see `slack.ts`);
 *   - Muse: nothing, so its runs are unpriced;
 *   - Gemini: not asked. The resolvers never pick it for a run, and its JSON
 *     modes change the stderr and exit code of a failed one.
 */
import { randomUUID } from 'crypto';
import { HUB_ASSISTANT_AGENT_ID } from '../shared/utils/hub.js';
import { getDb } from './db.js';
import { claudeResult, parseRecord } from './one-shot-output.js';
import { createSpendRecorder } from './spend-ledger.js';
import { createStreamParser } from './stream-parser.js';
import type { StreamEvent } from './types.js';

/** The project a run is for, and the agent it runs as when it is one of the project's. */
export interface RunSpendTarget {
  projectId: string;
  agentId?: string | null;
}

type ResultEvent = Extract<StreamEvent, { type: 'result' }>;
type TokenFields = Pick<
  ResultEvent,
  'inputTokens' | 'cachedInputTokens' | 'cacheWriteTokens' | 'outputTokens'
>;

const num = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;

/** Token counts the CLI reports and the stream parser does not read. */
function extraTokens(engine: string, line: string): TokenFields | null {
  if (engine !== 'cursor-agent') return null;
  const usage = parseRecord(line)?.usage as Record<string, unknown> | undefined;
  if (!usage) return null;
  // Input excludes both cache buckets.
  return {
    inputTokens: num(usage.inputTokens),
    cachedInputTokens: num(usage.cacheReadTokens),
    cacheWriteTokens: num(usage.cacheWriteTokens),
    outputTokens: num(usage.outputTokens),
  };
}

/**
 * Records that show the model worked. The stream parser cannot tell alone: it
 * drops or holds back some of them so that chat does not show a text or a tool
 * call twice.
 */
function showsWork(engine: string, line: string): boolean {
  const record = parseRecord(line);
  if (!record) return false;
  const type = String(record.type);
  if (engine === 'cursor-agent') {
    return ['assistant', 'thinking', 'tool_call', 'usage'].includes(type);
  }
  if (engine === 'codex-cli') {
    const item = record.item as { type?: unknown } | undefined;
    return type.startsWith('item.') && item?.type !== 'error';
  }
  // Grok closes every model response with a `usage` record.
  return engine === 'grok-cli' && type === 'usage';
}

const reportsUsage = (event: StreamEvent): boolean =>
  event.type === 'result' &&
  (event.costUsd != null ||
    num(event.inputTokens) +
      num(event.outputTokens) +
      num(event.cachedInputTokens) +
      num(event.cacheWriteTokens) >
      0);

/** Collects what a run reported, from its stdout. */
export interface RunMeter {
  feed(text: string): void;
  /** Call once, when the CLI has exited. */
  end(): RunUsage;
}

export interface RunUsage {
  /** The events the ledger reads. */
  events: StreamEvent[];
  /** The model did something: it wrote, thought or used a tool. */
  worked: boolean;
}

export function createRunMeter(engine: string): RunMeter {
  const parser = createStreamParser(engine);
  const events: StreamEvent[] = [];
  let worked = false;
  let rest = '';

  const readLine = (line: string) => {
    worked ||= showsWork(engine, line);
    const record = engine === 'claude-code' ? claudeResult(line) : null;
    for (const event of parser.feed(`${record ? JSON.stringify(record) : line}\n`)) {
      if (event.type === 'result') events.push({ ...event, ...extraTokens(engine, line) });
      else if (event.type === 'system' && event.sessionId) events.push(event);
      else if (
        event.type === 'assistant_text' ||
        event.type === 'thinking' ||
        event.type === 'tool_use'
      ) {
        worked = true;
      }
    }
  };

  return {
    feed(text) {
      const lines = (rest + text).split('\n');
      rest = lines.pop() ?? '';
      lines.forEach(readLine);
    },
    end() {
      if (rest) readLine(rest);
      rest = '';
      return { events, worked };
    },
  };
}

/**
 * Writes the row of one finished run. A run that failed before the model did
 * anything, such as a missing login, has cost nothing and gets no row. Never
 * throws. `ledgerSessionId` groups runs that continue one CLI thread.
 */
export function recordRunSpend(
  target: RunSpendTarget,
  run: { engine: string; model: string | null; ledgerSessionId?: string },
  usage: RunUsage,
  answered: boolean,
): void {
  try {
    const ran = answered || usage.worked;
    if (!ran && !usage.events.some(reportsUsage)) return;
    const turnId = `run:${randomUUID()}`;
    const recorder = createSpendRecorder(getDb(), {
      turnId,
      projectId: target.projectId,
      // Not a session's id: a session's first epic must not claim this run.
      sessionId: run.ledgerSessionId ?? turnId,
      agentId: target.agentId || HUB_ASSISTANT_AGENT_ID,
      engine: run.engine,
      model: run.model?.trim() || null,
    });
    for (const event of usage.events) recorder.onEvent(event);
    recorder.finish(ran);
  } catch (err) {
    console.error(
      `[spend] recording a run for project ${target.projectId} failed:`,
      err instanceof Error ? err.message : err,
    );
  }
}
