import { Loader2 } from 'lucide-react';
import { useActiveTaskSessionIds } from '../ActiveTaskSessionsContext';
import { epicHasRunningSessions } from '@shared/utils/epicRunning';

/** Spinning "Working" pill while the epic's manager or any ticket session has a live turn. */
export default function EpicWorkingBadge({ epic, cards }: { epic: any; cards: any[] }) {
  const activeTaskSessionIds = useActiveTaskSessionIds();
  if (!epicHasRunningSessions(epic, cards, activeTaskSessionIds)) return null;
  return (
    <span
      className="inline-flex items-center gap-1 rounded bg-indigo-500/10 px-1.5 py-0.5 text-[10px] font-medium text-indigo-300"
      title="A session in this epic is running"
      data-testid={`epic-working-${epic.id}`}
    >
      <Loader2 size={10} className="animate-spin" aria-hidden />
      Working
    </span>
  );
}
