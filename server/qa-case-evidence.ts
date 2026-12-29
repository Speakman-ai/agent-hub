/**
 * Console errors and failed requests of a QA case, taken from the recorder of
 * the run's preview browser when the case's verdict is posted and stored with
 * the result. The browser and the environment are gone by the time a fix turn
 * reads it.
 *
 * Every verdict closes a window and stores where it ended: the newest record id
 * it saw and the requests still going then. The next verdict's window starts
 * there, whichever case it is for, so each record is read once and a request
 * counts for the case it failed in. What a window holds is added to what its
 * case already has, so judging a case again never loses anything.
 */
import { getDb, getStmts } from './db.js';
import { recordedPreviewProblems } from './browser-devtools.js';
import { previewBrowserSessionId, resolvePreviewDriveOrigin } from './preview/preview-react.js';
import { loadQaProjectPasswords } from './qa-environments.js';
import { redactQaSecrets } from './qa-secret-redaction.js';
import { resolveSessionPreviewTarget } from './qa-run-preview-target.js';
import type {
  CaptureRecord,
  CaptureStackFrame,
  NetworkRecord,
} from '../shared/utils/devtoolsCapture.js';

/** One line per distinct problem, credentials masked. */
export interface QaCaseEvidence {
  consoleErrors: string[];
  failedRequests: string[];
}

type StoredEvidence = QaCaseEvidence & {
  /** Order of the verdicts; record ids can tie. */
  seq: number;
  lastId: number;
  pending: number[];
};

const MAX_LINES = 10;
/** Per case, over all of its windows. */
const MAX_CASE_LINES = 30;
const MAX_LINE_CHARS = 400;

function readStored(raw: string | null | undefined): StoredEvidence | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as StoredEvidence | null;
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

/** Null when the browser was not recorded while the case ran. */
export function parseQaCaseEvidence(raw: string | null | undefined): QaCaseEvidence | null {
  const stored = readStored(raw);
  if (!Array.isArray(stored?.consoleErrors) || !Array.isArray(stored.failedRequests)) return null;
  return { consoleErrors: stored.consoleErrors, failedRequests: stored.failedRequests };
}

/** One line each, the first ones kept, repeats counted. */
function distinctLines(lines: string[]): string[] {
  const counts = new Map<string, number>();
  for (const raw of lines) {
    const line = raw.replace(/\s+/g, ' ').trim();
    const text = line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line;
    counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  const out = [...counts].map(([text, n]) => (n > 1 ? `${text} (${n} times)` : text));
  return out.length > MAX_LINES
    ? [...out.slice(0, MAX_LINES), `(${out.length - MAX_LINES} more not shown)`]
    : out;
}

const at = (stack: CaptureStackFrame[] | null) =>
  stack?.[0] ? ` (at ${stack[0].url}:${stack[0].line}:${stack[0].column})` : '';

function errorLine(rec: CaptureRecord): string {
  if (rec.kind === 'exception') return `${rec.message}${at(rec.stack)}`;
  return rec.kind === 'console' ? `${rec.text}${at(rec.stack)}` : '';
}

function requestLine(rec: NetworkRecord): string {
  const why =
    rec.state === 'failed'
      ? (rec.failure?.corsError ??
        rec.failure?.blockedReason ??
        rec.failure?.errorText ??
        'request failed')
      : `${rec.status} ${rec.statusText}`.trim();
  return `${rec.method} ${rec.url} -> ${why}`;
}

/**
 * Store what the browser recorded for this case with its result. Only for runs
 * against a Finalize QA environment. Never throws: the verdict stands without it.
 */
export function captureQaCaseEvidence(runId: string, caseId: string): void {
  try {
    const s = getStmts();
    const run = s.getQaRun.get(runId);
    if (!run?.finalize_environment_id || !run.session_id) return;
    const target = resolveSessionPreviewTarget({
      stmts: s,
      sessionId: run.session_id,
      runtimes: [],
    });
    const pin = resolvePreviewDriveOrigin(target.runtime, target.ownerSessionId);
    if (!pin.ok) return;

    const results = s.listQaResultsByRun.all(runId);
    const own = readStored(results.find((r) => r.case_id === caseId)?.evidence);
    const newest = results
      .map((r) => readStored(r.evidence))
      .reduce((a, b) => (b && b.seq > (a?.seq ?? 0) ? b : a), null);
    const found = recordedPreviewProblems(previewBrowserSessionId(run.session_id), {
      origin: pin.origin,
      sinceId: newest?.lastId ?? 0,
      pending: newest?.pending ?? [],
    });
    if (!found) return;

    const projectId = s.getQaPlan.get(run.plan_id)?.project_id;
    const secrets = projectId ? loadQaProjectPasswords(projectId) : [];
    // The environment's own address means nothing once it is gone.
    const clean = (line: string) => redactQaSecrets(line.replaceAll(pin.origin, ''), secrets);
    const add = (had: string[] | undefined, lines: string[]) =>
      [...new Set([...(had ?? []), ...distinctLines(lines.map(clean))])].slice(0, MAX_CASE_LINES);
    // Also for a pass: the case may be judged again as failed.
    const stored: StoredEvidence = {
      seq: (newest?.seq ?? 0) + 1,
      lastId: found.lastId,
      pending: found.pending,
      consoleErrors: add(own?.consoleErrors, found.errors.map(errorLine)),
      failedRequests: add(own?.failedRequests, found.failedRequests.map(requestLine)),
    };
    getDb()
      .prepare('UPDATE qa_results SET evidence = ? WHERE run_id = ? AND case_id = ?')
      .run(JSON.stringify(stored), runId, caseId);
  } catch (err) {
    console.warn(`[qa] recording evidence failed run=${runId} case=${caseId}:`, err);
  }
}
