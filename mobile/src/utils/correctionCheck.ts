import { Alert } from 'react-native';
import { api } from './api';
import {
  createFindingCheckSuggestionStore,
  type FindingCheckSuggestionApi,
} from '@shared/utils/findingCheckSuggestionStore';
import type { CorrectionCheckSourceType } from '@shared/utils/correctionCheck';

/** Check suggestions for repeated review findings, shared by every mounted round. */
export const findingCheckSuggestionStore = createFindingCheckSuggestionStore({
  getRunCheckSuggestions: (runId) =>
    api.getRunCheckSuggestions(runId) as ReturnType<
      FindingCheckSuggestionApi['getRunCheckSuggestions']
    >,
  dismissCheckSuggestion: (projectId, key) => api.dismissCheckSuggestion(projectId, key),
  undoDismissCheckSuggestion: (projectId, key) => api.undoDismissCheckSuggestion(projectId, key),
});

/**
 * Start a "Turn into a check" session and open it. Errors surface as an alert;
 * returns the started session id, or null.
 */
export async function startCorrectionCheck(
  source: { sourceType: CorrectionCheckSourceType; sourceId: string },
  onOpenSession?: (agentId: string, sessionId: string) => void,
): Promise<string | null> {
  try {
    const res: any = await api.startCorrectionCheck(source);
    const sessionId = res?.session?.sessionId;
    const agentId = res?.session?.agentId;
    // The server stops suggesting a pattern once a check exists for it.
    findingCheckSuggestionStore.refreshAll();
    if (sessionId && agentId) onOpenSession?.(agentId, sessionId);
    return sessionId ?? null;
  } catch (e: any) {
    Alert.alert('Could not start the check', e?.message || 'Try again.');
    return null;
  }
}
