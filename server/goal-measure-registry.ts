/**
 * What a measure of a project's goals can be read from. Each source is registered
 * by the module that owns the figure; `project-goals.ts` reads whatever is
 * registered, and both clients list it.
 *
 * To add one, call {@link registerGoalMeasureSource} at the top level of a module
 * and import that module in `project-goals.ts`. A key that is taken throws.
 *
 * A source reads what the Hub already stores. It collects nothing and calls no
 * outside service. Its values are kept by day, so a figure over a rolling window
 * can be compared with itself before a change.
 */
import type { DbHandle } from './db.js';
import type { GoalMeasure } from '../shared/utils/projectGoals.js';
import type { Project } from './types.js';

export interface GoalMeasureContext {
  project: Project;
  /** The org the project is in, active when `read` is called but not after an await. */
  org: DbHandle;
  orgId: string;
  measure: GoalMeasure;
  /** Epoch ms. */
  now: number;
}

export type GoalMeasureResult = (
  | {
      value: number;
      /** ISO time a person entered it. Left out, it was read just now. */
      enteredAt?: string;
      enteredBy?: string | null;
    }
  /** One sentence for people. */
  | { unreadable: string }
) & {
  /**
   * What the figure is of, where that can change while the source stays the same, such as
   * the Stripe account of the project. Figures compare only when this is equal.
   */
  basis?: string;
};

export interface GoalMeasureSource {
  /** snake_case and stable: goals files name it. */
  key: string;
  label: string;
  /** What the number is and over which time, in one sentence. */
  description: string;
  /** `percent` (0 to 100), `usd`, or the word shown after the number. */
  unit: string;
  /** Sources are offered from low to high. */
  order: number;
  /** A person enters its numbers, which are stored under the measure's id. */
  entered?: true;
  /** Its figures have a `basis`. One without it is of nobody knows what. */
  hasBasis?: true;
  read: (ctx: GoalMeasureContext) => GoalMeasureResult | Promise<GoalMeasureResult>;
}

const sources = new Map<string, GoalMeasureSource>();

/** Returns a function that removes the source again. */
export function registerGoalMeasureSource(source: GoalMeasureSource): () => void {
  if (!/^[a-z][a-z0-9_]*$/.test(source.key)) {
    throw new Error(`goal measure source "${source.key}" is not snake_case`);
  }
  if (sources.has(source.key)) {
    throw new Error(`goal measure source "${source.key}" is registered already`);
  }
  sources.set(source.key, source);
  return () => {
    if (sources.get(source.key) === source) sources.delete(source.key);
  };
}

export const goalMeasureSource = (key: string): GoalMeasureSource | null =>
  sources.get(key) ?? null;

/** Whether two figures of a source are known to be of the same thing, so that they compare. */
export const sameBasis = (key: string, a: string | null, b: string | null): boolean =>
  a === b && (a !== null || !goalMeasureSource(key)?.hasBasis);

export function goalMeasureSources(): GoalMeasureSource[] {
  return [...sources.values()].sort((a, b) => a.order - b.order);
}
