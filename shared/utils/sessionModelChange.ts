/**
 * Session engine/model selection from the picker, on web and mobile.
 *
 * Selections for one session are sent one at a time, in the order they were
 * made. Overlapping requests let answers arrive out of order, and no amount
 * of bookkeeping on the answers recovers the server's state reliably; a
 * queue makes the order of answers the order of writes.
 *
 * - The picker shows the newest choice at once.
 * - A model choice that a newer one replaced before it was sent is skipped
 *   (an engine change counts as a model choice for its default model).
 * - Every answer the server gives is recorded in order; the session row
 *   receives the final confirmed state when the queue drains, and while a
 *   choice is pending the picker is not synced from the row.
 * - When the session's queue is empty, the picker shows the newest server
 *   state known: this client's answers or the session row, whichever changed
 *   last (another client's change arrives through the row). A refused
 *   choice falls back to it.
 * - A refusal is reported only for the newest choice; engine errors always.
 */

export interface SavedSessionModel {
  id: string;
  model: string;
}

/** The engine route answers with the session, which carries its model too. */
export interface SavedSessionEngine {
  id: string;
  engine: string;
  model?: string | null;
}

export interface SessionSelectionDeps {
  getActiveSessionId: () => string | null;
  /** The picker's values right now; they equal the session row when idle. */
  getPickerModel: () => string;
  getPickerEngine: () => string;
  setPickerModel: (model: string) => void;
  setPickerEngine: (engine: string) => void;
  saveModel: (sessionId: string, model: string) => Promise<SavedSessionModel>;
  saveEngine: (sessionId: string, engine: string) => Promise<SavedSessionEngine>;
  /** Record a saved value on the session row (whichever session it was). */
  applySaved: (saved: { id: string; model?: string; engine?: string }) => void;
  /** Tell the person why a selection did not happen. */
  onRefused: (message: string) => void;
}

interface Lane {
  tail: Promise<void>;
  queued: number;
  /** Id of the newest model choice (a pick, or an engine change's default). */
  newestModelChoice: number;
  /** The person's newest choice, shown whenever this session is open. */
  desired: { engine: string; model: string };
}

const errorText = (err: unknown, fallback: string) =>
  err instanceof Error && err.message ? err.message : fallback;

export function createSessionSelection(deps: SessionSelectionDeps) {
  let nextId = 0;
  const lanes = new Map<string, Lane>();
  /**
   * The newest server state known per session: this client's own answers,
   * and any change to the session row (another client's change arrives as a
   * session update). What the picker returns to when a queue drains.
   */
  const serverState = new Map<string, { model: string; engine: string }>();
  /** Last row value seen per session, so only real changes are recorded. */
  const lastSeenRow = new Map<string, string>();

  function recordServer(sessionId: string, value: { model?: string | null; engine?: string }) {
    const prev = serverState.get(sessionId);
    const model = value.model || prev?.model;
    const engine = value.engine || prev?.engine;
    if (model && engine) serverState.set(sessionId, { model, engine });
  }

  /**
   * Feed the session list after each render. A row is recorded only when it
   * differs from the last one seen for that session, so a render that still
   * shows older data never overrides a newer answer.
   */
  function observeSessions(
    rows: ReadonlyArray<{ id?: unknown; model?: unknown; engine?: unknown }> | null | undefined,
  ): void {
    for (const row of rows ?? []) {
      if (typeof row?.id !== 'string') continue;
      if (typeof row.model !== 'string' || typeof row.engine !== 'string') continue;
      const key = `${row.engine}\u0000${row.model}`;
      if (lastSeenRow.get(row.id) === key) continue;
      lastSeenRow.set(row.id, key);
      recordServer(row.id, { model: row.model, engine: row.engine });
    }
  }

  function laneFor(sessionId: string): Lane {
    let lane = lanes.get(sessionId);
    if (!lane) {
      // Idle, the picker shows the session row.
      if (!serverState.has(sessionId)) {
        recordServer(sessionId, { model: deps.getPickerModel(), engine: deps.getPickerEngine() });
      }
      const base = serverState.get(sessionId) ?? {
        model: deps.getPickerModel(),
        engine: deps.getPickerEngine(),
      };
      lane = {
        tail: Promise.resolve(),
        queued: 0,
        newestModelChoice: 0,
        desired: { ...base },
      };
      lanes.set(sessionId, lane);
    }
    return lane;
  }

  function enqueue(sessionId: string, lane: Lane, step: () => Promise<void>): Promise<void> {
    lane.queued++;
    const done = lane.tail.then(step).finally(() => {
      lane.queued--;
      if (lane.queued > 0) return;
      if (lanes.get(sessionId) === lane) lanes.delete(sessionId);
      const server = serverState.get(sessionId);
      if (!server) return;
      // The row gets the final confirmed state only now: an intermediate
      // answer written to the row would be copied into the picker over a
      // choice still waiting in the queue.
      deps.applySaved({ id: sessionId, model: server.model, engine: server.engine });
      if (deps.getActiveSessionId() === sessionId) {
        deps.setPickerEngine(server.engine);
        deps.setPickerModel(server.model);
      }
    });
    lane.tail = done.catch(() => {});
    return done;
  }

  function recordModel(sessionId: string, model: string | null | undefined) {
    if (!model) return;
    recordServer(sessionId, { model });
  }

  function changeModel(model: string): Promise<void> {
    const sessionId = deps.getActiveSessionId();
    if (!sessionId) {
      deps.setPickerModel(model);
      return Promise.resolve();
    }
    const lane = laneFor(sessionId);
    lane.desired.model = model;
    deps.setPickerModel(model);
    const choice = ++nextId;
    lane.newestModelChoice = choice;
    return enqueue(sessionId, lane, async () => {
      if (lane.newestModelChoice !== choice) return;
      try {
        const saved = await deps.saveModel(sessionId, model);
        recordModel(sessionId, saved.model);
      } catch (err) {
        if (lane.newestModelChoice === choice) {
          deps.onRefused(errorText(err, 'Failed to change model'));
        }
      }
    });
  }

  /**
   * Switch the session's engine and, unless a newer model choice is made
   * before it is sent, save `defaultModel` with it.
   */
  function changeEngine(
    engine: string,
    defaultModel: string,
    opts: { sessionId?: string | null; onError?: (message: string) => void } = {},
  ): Promise<void> {
    const sessionId = opts.sessionId !== undefined ? opts.sessionId : deps.getActiveSessionId();
    if (!sessionId) {
      deps.setPickerEngine(engine);
      deps.setPickerModel(defaultModel);
      return Promise.resolve();
    }
    const lane = laneFor(sessionId);
    lane.desired = { engine, model: defaultModel };
    if (deps.getActiveSessionId() === sessionId) {
      deps.setPickerEngine(engine);
      deps.setPickerModel(defaultModel);
    }
    const choice = ++nextId;
    lane.newestModelChoice = choice;
    const report = opts.onError ?? deps.onRefused;
    return enqueue(sessionId, lane, async () => {
      try {
        const saved = await deps.saveEngine(sessionId, engine);
        recordServer(sessionId, { engine: saved.engine });
        // The server resets a model the new engine cannot run.
        recordModel(sessionId, saved.model);
      } catch (err) {
        report(errorText(err, 'Failed to change engine'));
        return;
      }
      if (lane.newestModelChoice !== choice) return;
      try {
        const saved = await deps.saveModel(sessionId, defaultModel);
        recordModel(sessionId, saved.model);
      } catch (err) {
        if (lane.newestModelChoice === choice) report(errorText(err, 'Failed to change model'));
      }
    });
  }

  /**
   * The person's newest engine/model choice for a session while one is queued
   * or in flight, else null. The picker then belongs to the queue: opening
   * the session shows this choice rather than the row (useSessionPickerSync),
   * and the queue hands the row and the picker the confirmed state when it
   * drains.
   */
  function pendingChoice(
    sessionId: string | null | undefined,
  ): { engine: string; model: string } | null {
    const lane = sessionId ? lanes.get(sessionId) : undefined;
    return lane ? { ...lane.desired } : null;
  }

  function isPending(sessionId: string | null | undefined): boolean {
    return pendingChoice(sessionId) !== null;
  }

  return { changeModel, changeEngine, observeSessions, pendingChoice, isPending };
}

interface Ref<T> {
  current: T;
}

/**
 * The picker handlers as web and mobile wire them: refs give the live session
 * id and picker values, since the handlers outlive the render that made them.
 */
export function createSessionModelPicker(args: {
  activeSessionIdRef: Ref<string | null | undefined>;
  sessionModelRef: Ref<string>;
  sessionEngineRef: Ref<string>;
  setSessionModel: (model: string) => void;
  setSessionEngine: (engine: string) => void;
  saveModel: (sessionId: string, model: string) => Promise<SavedSessionModel>;
  saveEngine: (sessionId: string, engine: string) => Promise<SavedSessionEngine>;
  applySaved: (saved: { id: string; model?: string; engine?: string }) => void;
  notify: (message: string) => void;
}) {
  return createSessionSelection({
    getActiveSessionId: () => args.activeSessionIdRef.current ?? null,
    getPickerModel: () => args.sessionModelRef.current,
    getPickerEngine: () => args.sessionEngineRef.current,
    setPickerModel: (model) => {
      args.sessionModelRef.current = model;
      args.setSessionModel(model);
    },
    setPickerEngine: (engine) => {
      args.sessionEngineRef.current = engine;
      args.setSessionEngine(engine);
    },
    saveModel: args.saveModel,
    saveEngine: args.saveEngine,
    applySaved: args.applySaved,
    onRefused: args.notify,
  });
}
