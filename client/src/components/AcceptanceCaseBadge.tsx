import { acceptanceCaseBadge } from '@shared/utils/acceptanceCaseReview';

const TONES = {
  draft: 'bg-amber-500/10 text-amber-300',
  approved: 'bg-emerald-500/10 text-emerald-300',
  stale: 'bg-orange-500/15 text-orange-300',
  waiting: 'bg-rose-500/15 text-rose-300',
};

/** State of a board card's acceptance cases. */
export default function AcceptanceCaseBadge({
  state,
  waiting = false,
}: {
  state: unknown;
  waiting?: boolean;
}) {
  const badge = acceptanceCaseBadge(state, waiting);
  if (!badge) return null;
  return (
    <span
      className={`text-[10px] font-medium px-1.5 py-0.5 rounded-md ${TONES[badge.tone]}`}
      title={badge.title}
      data-testid="card-acceptance-cases-badge"
    >
      {badge.label}
    </span>
  );
}
