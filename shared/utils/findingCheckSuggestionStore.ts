/**
 * Shared state for the repeated-finding check suggestions shown in Finalize
 * review round blocks. Every mounted block of a run reads one cached list, so:
 *
 * - a newer round mounting refetches, and older rounds drop a pattern whose
 *   `latestRoundInRun` moved past them without remounting;
 * - a started correction check refetches every mounted run (the server stops
 *   suggesting that pattern);
 * - a dismissal or undo shows in every mounted block at once.
 *
 * Framework-free: web and mobile wrap it with `useSyncExternalStore`.
 */
import type { FindingCheckSuggestion } from './correctionCheck';

export interface FindingCheckSuggestionApi {
  getRunCheckSuggestions: (
    runId: string,
  ) => Promise<{ projectId: string; suggestions: FindingCheckSuggestion[] }>;
  dismissCheckSuggestion: (projectId: string, findingKey: string) => Promise<unknown>;
  undoDismissCheckSuggestion: (projectId: string, findingKey: string) => Promise<unknown>;
}

export interface RunSuggestionSnapshot {
  projectId: string | null;
  suggestions: FindingCheckSuggestion[];
  /** Keys dismissed from this client, kept visible so they can be undone. */
  dismissed: ReadonlySet<string>;
}

interface RunEntry {
  snapshot: RunSuggestionSnapshot;
  listeners: Set<() => void>;
  rounds: Map<number, number>;
  loaded: boolean;
  inFlight: boolean;
  queued: boolean;
  fetchedForRound: number;
}

const EMPTY: RunSuggestionSnapshot = { projectId: null, suggestions: [], dismissed: new Set() };

export function createFindingCheckSuggestionStore(api: FindingCheckSuggestionApi) {
  const runs = new Map<string, RunEntry>();
  const dismissedByProject = new Map<string, Set<string>>();

  const maxRound = (e: RunEntry) => Math.max(0, ...e.rounds.keys());
  const dismissedFor = (projectId: string | null) =>
    (projectId && dismissedByProject.get(projectId)) || new Set<string>();

  function publish(e: RunEntry, next: Partial<RunSuggestionSnapshot>) {
    const projectId = next.projectId ?? e.snapshot.projectId;
    e.snapshot = {
      projectId,
      suggestions: next.suggestions ?? e.snapshot.suggestions,
      dismissed: new Set(dismissedFor(projectId)),
    };
    for (const l of e.listeners) l();
  }

  async function load(runId: string, e: RunEntry) {
    e.inFlight = true;
    e.queued = false;
    e.fetchedForRound = maxRound(e);
    try {
      const res = await api.getRunCheckSuggestions(runId);
      const dismissed = dismissedFor(res.projectId);
      // The server leaves dismissed patterns out; keep the ones this client
      // dismissed so their Undo row stays put.
      const kept = e.snapshot.suggestions.filter(
        (s) =>
          dismissed.has(s.findingKey) &&
          !res.suggestions.some((n) => n.findingKey === s.findingKey),
      );
      e.loaded = true;
      publish(e, { projectId: res.projectId, suggestions: [...res.suggestions, ...kept] });
    } catch {
      // Keep the last good list.
    } finally {
      e.inFlight = false;
      if (runs.get(runId) === e && (e.queued || maxRound(e) > e.fetchedForRound)) {
        void load(runId, e);
      }
    }
  }

  /** Coalesce: blocks that mount in the same tick share one request. */
  function schedule(runId: string, e: RunEntry) {
    if (e.inFlight) {
      e.queued = true;
      return;
    }
    if (e.queued) return;
    e.queued = true;
    void Promise.resolve().then(() => {
      if (runs.get(runId) === e && e.queued && !e.inFlight) void load(runId, e);
    });
  }

  return {
    subscribe(runId: string, round: number, listener: () => void): () => void {
      let e = runs.get(runId);
      if (!e) {
        e = {
          snapshot: EMPTY,
          listeners: new Set(),
          rounds: new Map(),
          loaded: false,
          inFlight: false,
          queued: false,
          fetchedForRound: 0,
        };
        runs.set(runId, e);
      }
      const entry = e;
      const newer = round > maxRound(entry);
      entry.listeners.add(listener);
      entry.rounds.set(round, (entry.rounds.get(round) ?? 0) + 1);
      if (!entry.loaded || newer) schedule(runId, entry);
      return () => {
        entry.listeners.delete(listener);
        const n = (entry.rounds.get(round) ?? 1) - 1;
        if (n > 0) entry.rounds.set(round, n);
        else entry.rounds.delete(round);
        if (entry.listeners.size === 0) runs.delete(runId);
      };
    },

    getSnapshot(runId: string): RunSuggestionSnapshot {
      return runs.get(runId)?.snapshot ?? EMPTY;
    },

    /** Refetch every mounted run (after a correction check starts). */
    refreshAll() {
      for (const [runId, e] of runs) schedule(runId, e);
    },

    async setDismissed(projectId: string, findingKey: string, dismissed: boolean) {
      if (dismissed) await api.dismissCheckSuggestion(projectId, findingKey);
      else await api.undoDismissCheckSuggestion(projectId, findingKey);
      const set = dismissedByProject.get(projectId) ?? new Set<string>();
      if (dismissed) set.add(findingKey);
      else set.delete(findingKey);
      dismissedByProject.set(projectId, set);
      for (const [runId, e] of runs) {
        if (e.snapshot.projectId !== projectId) continue;
        if (dismissed) {
          publish(e, {});
          continue;
        }
        // The cached card may no longer be eligible (a check started while it
        // was dismissed). Drop it and let the server decide whether it returns.
        publish(e, {
          suggestions: e.snapshot.suggestions.filter((s) => s.findingKey !== findingKey),
        });
        schedule(runId, e);
      }
    },

    /** Drop all state (tests). */
    clear() {
      runs.clear();
      dismissedByProject.clear();
    },
  };
}

export type FindingCheckSuggestionStore = ReturnType<typeof createFindingCheckSuggestionStore>;
