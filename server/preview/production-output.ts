/**
 * What a production app prints, on the project's Logs page. Its host sends new lines
 * every few seconds (`finalize/runner-agent-production-observe.ts`); they are stored as
 * records of a log source that Agent Hub makes itself and that has no token, so nothing
 * else can write to it. Retention, quota, redaction, live view and issues are those of
 * every other source.
 *
 * Only for projects created with the self-running option. The requests visitors make are
 * a stream of their own on the edge and do not come through here.
 */
import { hearStripeRefusals } from '../billing/stripe-refusals.js';
import {
  MAX_OUTPUT_LINES,
  OUTPUT_TIME,
  type ProductionOutputBatch,
  type ProductionOutputLine,
  wholeLineOrNote,
} from '../finalize/production-job-wire.js';
import {
  normalizeAhBatch,
  severityTextToNumber,
  type AhLogRecordInput,
} from '../logs/log-ingest.js';
import { buildRedactionConfig } from '../logs/log-redaction.js';
import { BUILT_IN_SOURCE_PREFIX, ensureBuiltInLogSource } from '../logs/log-sources-store.js';
import { writeLogRecordsNow } from '../logs/log-write-queue.js';
import { getLogsDb } from '../logs/logs-db.js';
import { MAX_BATCH_RECORDS, SEVERITY_NUMBER } from '../logs/logs-schema.js';
import type { Project } from '../types.js';
import { PRODUCTION_ENVIRONMENT } from './production-environment.js';
import type { ProductionInstance } from './production-environment-store.js';

export const productionLogSourceId = (projectId: string): string =>
  `${BUILT_IN_SOURCE_PREFIX}production:${projectId}`;

/** Part of creating a self-running project, and again when its first line arrives. */
export function ensureProductionLogSource(project: Project, now = Date.now()): void {
  if (!project.autonomy) return;
  ensureBuiltInLogSource(
    {
      id: productionLogSourceId(project.id),
      projectId: project.id,
      name: 'Production app',
      environment: PRODUCTION_ENVIRONMENT,
    },
    now,
  );
}

// Cursors

/** The last line the Hub has, null when a host has asked and nothing came yet. */
export function outputCursor(instanceId: string, service: string): string | null | undefined {
  return getLogsDb()
    .prepare('SELECT at FROM production_log_cursors WHERE instance_id = ? AND service = ?')
    .pluck()
    .get(instanceId, service) as string | null | undefined;
}

function setOutputCursor(instanceId: string, service: string, at: string | null): void {
  getLogsDb()
    .prepare(
      `INSERT INTO production_log_cursors (instance_id, service, at) VALUES (?, ?, ?)
       ON CONFLICT(instance_id, service) DO UPDATE SET at = excluded.at`,
    )
    .run(instanceId, service, at);
}

/** Whether a host reads this instance's output, and whether any came. */
export function outputState(instanceId: string): 'not_read' | 'silent' | 'arrives' {
  const row = getLogsDb()
    .prepare(
      'SELECT COUNT(*) AS n, MAX(at) AS at FROM production_log_cursors WHERE instance_id = ?',
    )
    .get(instanceId) as { n: number; at: string | null };
  if (row.n === 0) return 'not_read';
  return row.at === null ? 'silent' : 'arrives';
}

/** Never throws: a log store that is down must not keep an app from being taken down. */
export function forgetOutputCursors(instanceId: string): void {
  try {
    getLogsDb().prepare('DELETE FROM production_log_cursors WHERE instance_id = ?').run(instanceId);
  } catch {
    // The row stays, and nothing asks for it again.
  }
}

// Severity

const LEVEL =
  /^[^A-Za-z]{0,40}(?:[\w.-]+[\s:|]+)?[[(<]?(TRACE|DEBUG|INFO|NOTICE|WARN|WARNING|ERROR|ERR|FATAL|CRITICAL|CRIT|ALERT|EMERGENCY)\b/;
const LOGFMT_LEVEL = /\b(?:level|lvl|severity)=["']?([A-Za-z]+)/;
/** `TypeError: x is not a function`, also after "Uncaught". */
const EXCEPTION =
  /^(?:Uncaught |Unhandled )?(?:[\w$.]*(?:Error|Exception)|panic|Traceback)\b.*[:(]/;

/** Pino and bunyan count 10, 20, ... 60. */
const NUMBERED = ['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'];

function jsonLevel(text: string): number {
  try {
    const entry = JSON.parse(text) as Record<string, unknown>;
    const level = entry.level ?? entry.severity ?? entry.lvl ?? entry.levelname;
    if (typeof level === 'number') return severityTextToNumber(NUMBERED[level / 10 - 1] ?? '');
    return typeof level === 'string' ? severityTextToNumber(level) : 0;
  } catch {
    return 0;
  }
}

/**
 * What a line says of itself, 0 when nothing. Which stream it came on decides nothing:
 * many servers write ordinary messages to stderr.
 */
export function severityOfLine(text: string): number {
  if (text.startsWith('{')) return jsonLevel(text);
  const named = LEVEL.exec(text)?.[1] ?? LOGFMT_LEVEL.exec(text)?.[1];
  if (named) return severityTextToNumber(named);
  return EXCEPTION.test(text) ? SEVERITY_NUMBER.ERROR : 0;
}

// Batches

/** From a request body. Null when it is not one. */
export function parseOutputBatch(raw: unknown): ProductionOutputBatch | null {
  const b = (raw ?? {}) as Partial<ProductionOutputBatch>;
  if (typeof b.instanceId !== 'string' || typeof b.service !== 'string') return null;
  if (!b.service || b.service.length > 200) return null;
  if (!Array.isArray(b.lines) || b.lines.length > MAX_OUTPUT_LINES) return null;
  const lines = b.lines.filter(
    (l): l is ProductionOutputLine =>
      typeof l?.text === 'string' && typeof l.at === 'string' && OUTPUT_TIME.test(l.at),
  );
  return { instanceId: b.instanceId, service: b.service, lines, cut: b.cut === true };
}

const nanos = (at: string): string =>
  `${Date.parse(`${at.slice(0, 19)}Z`) / 1000}${at.slice(20, 29)}`;

/**
 * Store the lines the Hub does not have. Answers with the time of the last one it has
 * now, which is only once they are stored. When the log store takes nothing now, that is
 * where it was, and the host sends them again. Throws when a write fails.
 */
export function storeOutput(args: {
  project: Project;
  instance: ProductionInstance;
  batch: ProductionOutputBatch;
  /** Takes the secrets the app was started with out of a line. */
  mask: (line: string) => string;
  now: number;
}): string | null {
  const { project, instance, batch, mask, now } = args;
  const { service } = batch;
  const cursor = outputCursor(instance.id, service);
  if (cursor === undefined) setOutputCursor(instance.id, service, null);
  const after = cursor ?? null;
  const lines = batch.lines.filter((l) => after === null || l.at > after);
  const last = lines.at(-1);
  if (!last) return after;

  ensureProductionLogSource(project, now);
  const about = {
    'agent_hub.instance': instance.id,
    ...(instance.commitSha ? { 'commit.sha': instance.commitSha } : {}),
  };
  const masked = lines.map((l) => ({ ...l, body: mask(wholeLineOrNote(l.text)) }));
  const records: AhLogRecordInput[] = masked.map((l) => ({
    timeUnixNano: nanos(l.at),
    severityNumber: severityOfLine(l.text),
    body: l.body,
    attributes: { ...about, 'log.iostream': l.stream },
  }));
  if (batch.cut) {
    records.unshift({
      timeUnixNano: nanos(lines[0]!.at),
      severityNumber: SEVERITY_NUMBER.WARN,
      body: `Some output of ${service} before this line is missing: the app printed more than Agent Hub reads at a time.`,
      attributes: about,
    });
  }
  const ctx = {
    projectId: project.id,
    sourceId: productionLogSourceId(project.id),
    defaultServiceName: service,
    defaultEnvironment: PRODUCTION_ENVIRONMENT,
    redaction: buildRedactionConfig(project.logIngest ?? null),
    nowMs: now,
  };
  const rows = [];
  for (let i = 0; i < records.length; i += MAX_BATCH_RECORDS) {
    rows.push(
      ...normalizeAhBatch({ records: records.slice(i, i + MAX_BATCH_RECORDS) }, ctx).records,
    );
  }
  // Together, or a failed write or a crash in between would lose lines or store them twice.
  const stored = writeLogRecordsNow(rows, () => setOutputCursor(instance.id, service, last.at));
  if (!stored) return after;
  hearStripeRefusals(
    project,
    instance,
    masked.map(({ at, body }) => ({ at, text: body })),
    now,
  );
  return last.at;
}
