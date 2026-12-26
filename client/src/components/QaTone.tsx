import { AlertTriangle, CheckCircle2, Clock, Loader2, XCircle } from 'lucide-react';
import type { FinalizeQaTone } from '@shared/utils/finalizeQaProgress';

export const QA_TONE_TEXT: Record<FinalizeQaTone, string> = {
  ok: 'text-emerald-300',
  bad: 'text-red-300',
  warn: 'text-amber-300',
  active: 'text-indigo-300',
  idle: 'text-slate-400',
};
const TONE_ICON = {
  ok: CheckCircle2,
  bad: XCircle,
  warn: AlertTriangle,
  active: Loader2,
  idle: Clock,
} as const;

export function QaToneIcon({ tone }: { tone: FinalizeQaTone }) {
  const Icon = TONE_ICON[tone];
  return (
    <Icon
      size={14}
      aria-hidden
      className={`shrink-0 ${QA_TONE_TEXT[tone]} ${tone === 'active' ? 'animate-spin' : ''}`}
    />
  );
}
