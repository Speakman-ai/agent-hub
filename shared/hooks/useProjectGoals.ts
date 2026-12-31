import { useEffect, useState } from 'react';
import {
  ENTERED_NUMBER_SOURCE,
  GOALS_COPY,
  MAX_GOAL_MEASURES,
  editedDocument,
  emptyGoals,
  measureIdFor,
  parseMeasureNumber,
  type GoalMeasure,
  type GoalMeasureReading,
  type GoalsEdit,
  type ProjectGoals,
  type ProjectGoalsWire,
} from '../utils/projectGoals.js';
import { useLoaded, useSave, type ListedProject } from './useProjectAutonomy.js';

/** The values move, and a merge changes the file, without an event. */
export const GOALS_REFRESH_MS = 60_000;

export interface GoalsSession {
  id: string;
  agent_id: string;
}

/** The API calls of one client. Must keep its identity between renders. */
export interface GoalsSource {
  get: (projectId: string) => Promise<ProjectGoalsWire>;
  save: (projectId: string, edit: GoalsEdit) => Promise<{ session: GoalsSession }>;
  enter: (projectId: string, measureId: string, value: number) => Promise<unknown>;
}

/** The calls both clients' `api` objects have. Call it once per module. */
export function goalsSourceFrom(api: {
  getProjectGoals: GoalsSource['get'];
  saveProjectGoals: GoalsSource['save'];
  enterGoalValue: GoalsSource['enter'];
}): GoalsSource {
  return {
    get: (projectId) => api.getProjectGoals(projectId),
    save: (projectId, edit) => api.saveProjectGoals(projectId, edit),
    enter: (projectId, measureId, value) => api.enterGoalValue(projectId, measureId, value),
  };
}

const named = (goals: ProjectGoals): ProjectGoals => {
  const taken = goals.measures.map((m) => m.id).filter(Boolean);
  return {
    ...goals,
    measures: goals.measures.map((m) => {
      const id = m.id || measureIdFor(m.name, taken);
      if (!m.id) taken.push(id);
      return { ...m, id };
    }),
  };
};

/**
 * The goals in the project settings, the same on web and mobile. Loads nothing for a
 * project created without the self-running option.
 */
export function useProjectGoals(
  source: GoalsSource,
  project: ListedProject | null | undefined,
  revision: unknown,
  onSession?: (session: GoalsSession) => void,
) {
  const { projectId, data, failed, reload } = useLoaded(source.get, project, revision);
  const { busy, problem, save } = useSave(reload, undefined);
  const [draft, setDraft] = useState<GoalsEdit | null>(null);
  /** What is typed as a new number, by measure id. */
  const [numbers, setNumbers] = useState<Record<string, string>>({});
  const [notANumber, setNotANumber] = useState<string | null>(null);
  useEffect(() => {
    setDraft(null);
    setNumbers({});
    setNotANumber(null);
  }, [projectId]);

  const start = data && editedDocument(data);
  const setGoals = (change: (goals: ProjectGoals) => ProjectGoals) =>
    setDraft((d) => (d?.goals ? { ...d, goals: change(d.goals) } : d));
  const setMeasures = (change: (measures: GoalMeasure[]) => GoalMeasure[]) =>
    setGoals((goals) => ({ ...goals, measures: change(goals.measures) }));

  return {
    data,
    failed,
    reload,
    busy,
    problem,
    canEdit: !!data?.canEdit && !!start && data.pending?.open !== false,
    editLabel: start?.parseError
      ? GOALS_COPY.repair
      : start?.version
        ? GOALS_COPY.edit
        : GOALS_COPY.write,
    openPending: () => {
      if (data?.pending)
        onSession?.({ id: data.pending.sessionId, agent_id: data.pending.agentId });
    },

    draft,
    startEdit: () => {
      if (!start) return;
      setDraft(
        start.parseError
          ? { version: start.version, content: start.raw ?? '' }
          : { version: start.version, goals: start.goals ?? emptyGoals() },
      );
    },
    cancelEdit: () => setDraft(null),
    setText: (key: 'audience' | 'must' | 'mustNot' | 'notes', text: string) =>
      setGoals((goals) => ({ ...goals, [key]: text })),
    setContent: (content: string) => setDraft((d) => d && { ...d, content }),
    canAddMeasure: (draft?.goals?.measures.length ?? 0) < MAX_GOAL_MEASURES,
    addMeasure: () =>
      setMeasures((all) => [
        ...all,
        { id: '', name: '', source: data?.sources[0]?.key ?? ENTERED_NUMBER_SOURCE, unit: null },
      ]),
    setMeasure: (index: number, change: Partial<GoalMeasure>) =>
      setMeasures((all) => all.map((m, i) => (i === index ? { ...m, ...change } : m))),
    removeMeasure: (index: number) => setMeasures((all) => all.filter((_, i) => i !== index)),
    saveEdit: async (): Promise<void> => {
      if (!draft) return;
      let session: GoalsSession | undefined;
      const saved = await save(async () => {
        const edit = draft.goals ? { ...draft, goals: named(draft.goals) } : draft;
        ({ session } = await source.save(projectId!, edit));
      });
      if (!saved) return;
      setDraft(null);
      if (session) onSession?.(session);
    },

    numbers,
    notANumber,
    setNumber: (measureId: string, text: string) => {
      setNotANumber(null);
      setNumbers((all) => ({ ...all, [measureId]: text }));
    },
    enterNumber: async (measure: GoalMeasureReading): Promise<void> => {
      const value = parseMeasureNumber(numbers[measure.id] ?? '');
      if (value === null) {
        setNotANumber(measure.id);
        return;
      }
      if (await save(() => source.enter(projectId!, measure.id, value))) {
        setNumbers((all) => ({ ...all, [measure.id]: '' }));
      }
    },
  };
}
