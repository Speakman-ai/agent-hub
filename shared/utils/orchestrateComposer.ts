/**
 * Composer placeholder for an Orchestrate chat, shared by web and mobile.
 * Null for other modes.
 */
export interface OrchestrateComposerCopy {
  placeholder: string;
}

export const ORCHESTRATE_COMPOSER_COPY: OrchestrateComposerCopy = {
  placeholder: 'Plan the work, then start a session…',
};

export function orchestrateComposerCopy(
  sessionMode: string | null | undefined,
): OrchestrateComposerCopy | null {
  return sessionMode === 'orchestrate' ? ORCHESTRATE_COMPOSER_COPY : null;
}
