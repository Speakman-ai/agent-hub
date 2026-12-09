// The Security page's scanner rules live in shared/utils/securityScanner.ts so
// the mobile screen applies the same ones. This adds the web tints only.
import {
  triageVerdict as sharedTriageVerdict,
  type TriageTone,
} from '@shared/utils/securityScanner';

export * from '@shared/utils/securityScanner';

const TRIAGE_TONE_CLASS: Record<TriageTone, string> = {
  danger: 'bg-red-500/15 text-red-300 border-red-500/40',
  success: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40',
  warning: 'bg-amber-500/15 text-amber-300 border-amber-500/40',
  neutral: 'bg-gray-700/30 text-gray-300 border-gray-600/50',
};

export function triageVerdict(
  triage: any,
): { label: string; tone: TriageTone; className: string } | null {
  const v = sharedTriageVerdict(triage);
  return v ? { ...v, className: TRIAGE_TONE_CLASS[v.tone] } : null;
}
