import { Alert } from 'react-native';
import { api } from './api';
import type { CorrectionCheckSourceType } from '@shared/utils/correctionCheck';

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
    if (sessionId && agentId) onOpenSession?.(agentId, sessionId);
    return sessionId ?? null;
  } catch (e: any) {
    Alert.alert('Could not start the check', e?.message || 'Try again.');
    return null;
  }
}
