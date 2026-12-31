/**
 * What the plan of a launch has to contain and respect. The planning prompt lists every
 * item that applies, and Agent Hub does not take a plan that leaves a requirement out.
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
