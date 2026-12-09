// Presentation helpers shared by the Security page and its finding cards.

export function relativeTime(ms: any): string {
  if (!ms) return '';
  const diffMs = Date.now() - ms;
  const diffMins = Math.floor(diffMs / 60000);
  const diffHrs = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);
  if (diffMins < 1) return 'just now';
  if (diffMins < 60) return `${diffMins}m ago`;
  if (diffHrs < 24) return `${diffHrs}h ago`;
  if (diffDays < 30) return `${diffDays}d ago`;
  return new Date(ms).toLocaleDateString();
}

export const SEVERITY_BADGE = {
  critical: 'bg-red-500/20 text-red-300 border-red-500/40',
  high: 'bg-orange-500/20 text-orange-300 border-orange-500/40',
  medium: 'bg-amber-500/20 text-amber-300 border-amber-500/40',
  low: 'bg-gray-600/30 text-gray-300 border-gray-600/50',
  unknown: 'bg-gray-700/30 text-gray-400 border-gray-700/50',
} as Record<string, any>;

// Status → human label + badge tint.
export const STATUS_META = {
  open: { label: 'Open', className: 'bg-gray-800 text-gray-300' },
  fixed: { label: 'Fixed', className: 'bg-emerald-500/15 text-emerald-300' },
  dismissed: { label: 'Dismissed', className: 'bg-gray-800/60 text-gray-500' },
} as Record<string, any>;
