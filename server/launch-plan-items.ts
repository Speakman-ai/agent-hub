/**
 * What the plan of a launch has to contain and respect. The planning prompt lists every
 * item that applies, and Agent Hub does not take a plan that leaves a requirement out.
 * The product owner's later epics get the rules, and what a live app has to keep.
 *
 * A module adds its own with {@link registerLaunchPlanItem} at its top level and is
 * imported in `launch-plan-contract.ts`. An id that is taken throws. The rule text comes
 * from the module that enforces the rule, so the two cannot disagree.
 */
import type { Project } from './types.js';

export interface LaunchPlanContext {
  project: Project;
  /** What the project was created from. */
  description: string;
  /** Where the app will answer. Null when this Hub has no public addresses for apps. */
  publicUrl: string | null;
}

export interface LaunchPlanItem {
  /** snake_case and stable: a ticket names the requirement it delivers by it. */
  id: string;
  /**
   * `requirement`: a ticket must deliver it. `rule`: every ticket it touches must keep to
   * it, and no ticket has to name it.
   */
  kind: 'requirement' | 'rule';
  title: string;
  /** Items are listed from low to high. */
  order: number;
  /** Markdown, for the planning agent. */
  text: (ctx: LaunchPlanContext) => string;
  /**
   * For a requirement: what of it a live app has to keep, for the epics after the launch.
   * Left out, those are not told of it. A rule holds for them as it is.
   */
  keep?: (ctx: LaunchPlanContext) => string;
  /**
   * For a requirement: when a plan may leave it out, to follow "when". The reason then
   * stands in the epic description ({@link leftOutMark}). Without it a ticket has to.
   */
  mayLeaveOut?: string;
  /** Always, when left out. */
  applies?: (ctx: LaunchPlanContext) => boolean;
}

const items = new Map<string, LaunchPlanItem>();

/** Returns a function that removes the item again. */
export function registerLaunchPlanItem(item: LaunchPlanItem): () => void {
  if (!/^[a-z][a-z0-9_]*$/.test(item.id)) {
    throw new Error(`launch plan item id "${item.id}" is not snake_case`);
  }
  if (items.has(item.id)) throw new Error(`launch plan item "${item.id}" is registered already`);
  items.set(item.id, item);
  return () => {
    if (items.get(item.id) === item) items.delete(item.id);
  };
}

export function launchPlanItems(ctx: LaunchPlanContext): LaunchPlanItem[] {
  return [...items.values()]
    .filter((item) => item.applies?.(ctx) ?? true)
    .sort((a, b) => a.order - b.order);
}

/** How a ticket says that it delivers a requirement. */
export const launchItemMark = (id: string): string => `launch:${id}`;

/** Whether one of these ticket descriptions says that it delivers the requirement. */
export const deliversLaunchItem = (id: string, descriptions: readonly string[]): boolean => {
  const mark = new RegExp(`${launchItemMark(id)}(?![a-z0-9_])`);
  return descriptions.some((text) => mark.test(text));
};

/** How an epic description says that its plan leaves a requirement out. The reason follows. */
export const leftOutMark = (id: string): string => `skip:${id}:`;
const REASON_MIN = 20;

/** The reason an epic description gives for leaving a requirement out, or null. */
export function leftOutReason(id: string, epicDescription: string | null): string | null {
  const line = new RegExp(`skip:${id}(?![a-z0-9_])[ \\t:\`*]*([^\\n]*)`).exec(
    epicDescription ?? '',
  );
  const reason = line?.[1]?.trim() ?? '';
  return reason.length >= REASON_MIN ? reason : null;
}

/** What the plan of an epic for a live app has to respect: the rules, and what must stay. */
export const livePlanItems = (ctx: LaunchPlanContext): LaunchPlanItem[] =>
  launchPlanItems(ctx).flatMap((item) =>
    item.kind === 'rule' ? [item] : item.keep ? [{ ...item, text: item.keep }] : [],
  );
