/**
 * Names for a session's two independent settings, on every surface: its mode
 * (`session_mode`) and its Finalize automation level (`finalize_automation`).
 * No mode name may equal or start a level name, or the other way round, so
 * one is never read as the other.
 */

export const SESSION_MODE_LABELS = {
  chat: 'Chat',
  design: 'Design',
  scoping: 'Epic mode',
  'skill-builder': 'Skill Builder',
  consult: 'Consult',
  orchestrate: 'Orchestrate',
  hub: 'Hub',
  qa: 'QA',
  'no-guardrails': 'No Guardrails',
} as const;

export const FINALIZE_AUTOMATION_LEVELS = ['manual', 'review', 'push', 'merge'] as const;

export type FinalizeAutomationLevel = (typeof FINALIZE_AUTOMATION_LEVELS)[number];

export const FINALIZE_AUTOMATION_LABELS: Record<FinalizeAutomationLevel, string> = {
  manual: 'Build',
  review: 'Build and Review',
  push: 'Build and Push',
  merge: 'Auto Merge',
};

export function isFinalizeAutomationLevel(value: unknown): value is FinalizeAutomationLevel {
  return (FINALIZE_AUTOMATION_LEVELS as readonly unknown[]).includes(value);
}

/** Label for a stored level. Missing or unknown values run as `manual`, so they read as it. */
export function finalizeAutomationLabel(level: unknown): string {
  return FINALIZE_AUTOMATION_LABELS[isFinalizeAutomationLevel(level) ? level : 'manual'];
}

/** The levels as prompt text: "Build (`manual`), …, or Auto Merge (`merge`)". */
export function finalizeAutomationLevelList(): string {
  const items = FINALIZE_AUTOMATION_LEVELS.map(
    (level) => `${FINALIZE_AUTOMATION_LABELS[level]} (\`${level}\`)`,
  );
  return `${items.slice(0, -1).join(', ')}, or ${items[items.length - 1]}`;
}
