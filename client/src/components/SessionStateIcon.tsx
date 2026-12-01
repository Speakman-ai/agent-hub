import {
  MessageCircleQuestion,
  Loader2,
  FlaskConical,
  ScanEye,
  Clock,
  ArrowUpCircle,
  CloudUpload,
  GitMerge,
  CircleAlert,
  CircleCheck,
  Radio,
  Timer,
} from 'lucide-react';
import { sessionStateMeta } from '@shared/utils/sessionState';
import { pollingStateLabel } from '@shared/utils/sessionPoller';

// Map the shared metadata's icon name → the actual lucide component. Keeping
// this table here (rather than in shared) keeps `shared/` framework-free.
const ICONS = {
  MessageCircleQuestion,
  Loader2,
  FlaskConical,
  ScanEye,
  Clock,
  ArrowUpCircle,
  CloudUpload,
  GitMerge,
  CircleAlert,
  CircleCheck,
  Radio,
  Timer,
} as Record<string, any>;

// Semantic color token → Tailwind text class. Centralized so web stays in sync
// with the shared metadata and any future surface can map the same tokens.
const COLOR_CLASS = {
  amber: 'text-amber-400',
  indigo: 'text-indigo-400',
  violet: 'text-violet-400',
  sky: 'text-sky-400',
  slate: 'text-slate-400',
  teal: 'text-teal-400',
  emerald: 'text-emerald-400',
  rose: 'text-rose-400',
} as Record<string, any>;

const ANIM_CLASS = {
  spin: 'animate-spin',
  pulse: 'animate-pulse',
  none: '',
} as Record<string, any>;

/**
 * Always-present, single-glyph indicator of a session's lifecycle state.
 * Renders one lucide icon (color + animation per the shared metadata) and never
 * returns null, so every session row carries a state icon.
 *
 * `pollerNextRunAt` adds the next check time to the `polling` label.
 *
 * @param {{ state: string, size?: number, className?: string, testId?: string, label?: string, pollerNextRunAt?: string|null }} props
 */
export default function SessionStateIcon({
  state,
  size = 12,
  className = '',
  testId = 'session-state-icon',
  label,
  pollerNextRunAt,
}: any) {
  const meta = sessionStateMeta(state);
  const title =
    typeof label === 'string' && label
      ? label
      : state === 'polling'
        ? pollingStateLabel(pollerNextRunAt)
        : meta.label;
  const Icon = ICONS[meta.icon] || MessageCircleQuestion;
  const color = COLOR_CLASS[meta.color] || 'text-gray-400';
  const anim = ANIM_CLASS[meta.anim] || '';
  return (
    <Icon
      size={size}
      data-testid={testId}
      data-session-state={state}
      className={`flex-shrink-0 ${color} ${anim} ${className}`.trim()}
      aria-label={title}
    >
      <title>{title}</title>
    </Icon>
  );
}
