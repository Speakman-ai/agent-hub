import { SIGNAL_SOURCE_LABELS, signalSourceOf } from '@shared/utils/signals';

/** The production signal source a board card was filed from. */
export default function SignalSourceBadge({ source }: { source: unknown }) {
  const known = signalSourceOf(source);
  if (!known) return null;
  return (
    <span
      className="whitespace-nowrap text-[10px] font-medium px-1.5 py-0.5 rounded-md bg-violet-500/15 text-violet-300"
      title={`Filed by the Hub from a production signal: ${SIGNAL_SOURCE_LABELS[known]}`}
      data-testid="signal-source-badge"
    >
      {SIGNAL_SOURCE_LABELS[known]}
    </span>
  );
}
