/** Name prefixes of the guided setup sessions a project page opens. */
export const SETUP_WIZARD_SESSION_PREFIXES = [
  '[Preview Setup]',
  '[Dev Server Setup]',
  '[Finalize Setup]',
  '[RUM Setup]',
  '[Deploy Setup]',
  '[Logs Setup]',
  '[Infra Setup]',
  '[QA Setup]',
] as const;

/** Name prefix of the sessions that add feature voting to a customer's app. */
export const VOTING_SCAFFOLDER_SESSION_PREFIX = '[Voting Setup]';

/** Whether the session was opened to set something up in the project, by its name. */
export function isGuidedSetupSession(
  session: { name?: string | null } | null | undefined,
): boolean {
  const name = session?.name;
  if (typeof name !== 'string') return false;
  return [...SETUP_WIZARD_SESSION_PREFIXES, VOTING_SCAFFOLDER_SESSION_PREFIX].some((prefix) =>
    name.startsWith(prefix),
  );
}
