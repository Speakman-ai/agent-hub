/**
 * The latest ship state main pushed for this window's session (see
 * ShipState in code-mode-editor-protocol.ts), with a change event. The
 * Finalize status, Problems, review comments and epic views read it from
 * here. No vscode import, so it runs in plain tests.
 */
import type { ShipState } from '../../code-mode-editor-protocol.js';

export interface ShipStateStore {
  current(): ShipState | null;
  /** Replace the state; false (and no event) when it is the same as the current one. */
  set(next: ShipState): boolean;
  onDidChange(listener: (next: ShipState, previous: ShipState | null) => void): {
    dispose(): void;
  };
}

export function createShipStateStore(): ShipStateStore {
  let state: ShipState | null = null;
  let json: string | null = null;
  let listeners: Array<(next: ShipState, previous: ShipState | null) => void> = [];
  return {
    current: () => state,
    set(next) {
      const nextJson = JSON.stringify(next);
      if (nextJson === json) return false;
      const previous = state;
      state = next;
      json = nextJson;
      for (const l of [...listeners]) l(next, previous);
      return true;
    },
    onDidChange(listener) {
      listeners.push(listener);
      return {
        dispose: () => {
          listeners = listeners.filter((l) => l !== listener);
        },
      };
    },
  };
}

function where(loc: { path: string; line?: number } | undefined): string {
  if (!loc) return '';
  return loc.line ? ` at ${loc.path}:${loc.line}` : ` at ${loc.path}`;
}

/** Output channel lines describing what changed between two states. */
export function describeShipStateChange(previous: ShipState | null, next: ShipState): string[] {
  const lines: string[] = [];
  const run = next.run;
  const prevRun = previous?.run ?? null;
  if (previous ? previous.hubReachable !== next.hubReachable : !next.hubReachable) {
    lines.push(
      next.hubReachable
        ? 'Hub reachable again.'
        : run
          ? 'Hub unreachable; showing the last state.'
          : 'Hub unreachable; Finalize state will show once it answers.',
    );
  }
  if (!run) {
    // Unreachable with nothing seen yet: there is no run to report either way.
    if (next.hubReachable && (prevRun || !previous || !previous.hubReachable)) {
      lines.push('Finalize: no run for this session yet.');
    }
    return lines;
  }
  const sameRun = prevRun?.id === run.id;
  if (!sameRun) {
    lines.push(
      `Finalize run ${run.id}: ${run.status}${run.phase ? ` (${run.phase})` : ''}, level ${run.level}.`,
    );
  } else if (prevRun.status !== run.status || prevRun.phase !== run.phase) {
    lines.push(`Finalize: ${run.status}${run.phase ? ` (${run.phase})` : ''}.`);
  }
  if (run.outcome && (!sameRun || prevRun.outcome !== run.outcome)) {
    lines.push(
      `Finalize ${run.outcome}${run.failureReason ? `: ${run.failureReason}` : ''}${run.prUrl ? ` (${run.prUrl})` : ''}.`,
    );
  }
  const prevJobs = new Map(
    (sameRun ? (previous?.jobs ?? []) : []).map((j) => [`${j.name}\u0000${j.shard}`, j.status]),
  );
  for (const job of next.jobs) {
    const before = prevJobs.get(`${job.name}\u0000${job.shard}`);
    if (before === job.status || (!before && job.status === 'queued')) continue;
    const secs = job.durationMs !== null ? ` in ${Math.round(job.durationMs / 1000)}s` : '';
    lines.push(`Job ${job.name}${job.shard ? ` (${job.shard})` : ''}: ${job.status}${secs}.`);
  }
  const prevFailures = new Set(
    (sameRun ? (previous?.failures ?? []) : []).map((f) => JSON.stringify(f)),
  );
  for (const f of next.failures) {
    if (prevFailures.has(JSON.stringify(f))) continue;
    const test = f.test ? `${f.test}: ` : '';
    lines.push(`Failure [${f.kind}] ${test}${f.message}${where(f.location)}.`);
  }
  const prevFindings = new Map(
    (sameRun ? (previous?.findings ?? []) : []).map((f) => [f.id, f.status]),
  );
  for (const f of next.findings) {
    const before = prevFindings.get(f.id);
    if (before === f.status) continue;
    const firstLine = f.body.split('\n')[0].slice(0, 200);
    lines.push(
      `Review finding (${f.status}${f.severity !== null ? `, severity ${f.severity}` : ''})${where(f.location)}: ${firstLine}`,
    );
  }
  return lines;
}
