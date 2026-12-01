import { useCallback, useMemo, useState } from 'react';
import { Archive, BookOpen, Loader2, RotateCcw, ThumbsDown, ThumbsUp } from 'lucide-react';
import { api } from '../utils/api';
import { formatDateTime } from '../utils/time';
import { hasRole, isLocalBundledDeployment } from '../utils/auth';

export interface SkillLessonView {
  id: string;
  skillId: string;
  skillName?: string;
  text: string;
  status: 'active' | 'retired';
  origin: 'approved' | 'migrated' | 'manual';
  createdAt: string;
  sessionId: string | null;
  agentId: string | null;
  helpful: number;
  harmful: number;
  /** Advisory flag from the outcome counters; absent from older servers. */
  review?: { flagged: boolean; samples: number; minSamples: number };
  history: Array<{ action: string }>;
}

/** Tooltip for the review flag: the counts behind it, and what they do not prove. */
export function lessonReviewTitle(lesson: Pick<SkillLessonView, 'helpful' | 'harmful'>): string {
  const samples = lesson.helpful + lesson.harmful;
  return (
    `${lesson.harmful} of ${samples} credited runs went badly while this lesson was loaded. ` +
    'This is correlation, not proof. Read the lesson and decide whether to keep it.'
  );
}

const ORIGIN_LABEL: Record<SkillLessonView['origin'], string> = {
  approved: 'approved',
  migrated: 'migrated',
  manual: 'added by hand',
};

/**
 * Stored skill lessons with their counters, grouped by skill. Retire removes
 * a lesson from SKILL.md but keeps it (and its history) so it can be restored.
 * Lesson text is rendered as plain text: it started as agent output.
 */
export function LearnedLessonsSection({
  projectId,
  lessons,
  onChanged,
  onOpenSession,
}: {
  projectId: string;
  lessons: SkillLessonView[];
  onChanged?: () => void;
  onOpenSession?: (target: { sessionId: string; agentId: string | null }) => void;
}) {
  const canManage = hasRole('Admin') || isLocalBundledDeployment();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showRetired, setShowRetired] = useState(false);

  const visible = useMemo(
    () => lessons.filter((l) => showRetired || l.status === 'active'),
    [lessons, showRetired],
  );
  const retiredCount = lessons.filter((l) => l.status === 'retired').length;
  const bySkill = useMemo(() => {
    const groups = new Map<string, SkillLessonView[]>();
    for (const lesson of visible) {
      const list = groups.get(lesson.skillId) ?? [];
      list.push(lesson);
      groups.set(lesson.skillId, list);
    }
    return [...groups.entries()];
  }, [visible]);

  const setStatus = useCallback(
    async (lesson: SkillLessonView, action: 'retire' | 'restore') => {
      setBusyId(lesson.id);
      setError(null);
      try {
        if (action === 'retire') {
          await api.retireSkillLesson(projectId, lesson.skillId, lesson.id);
        } else {
          await api.restoreSkillLesson(projectId, lesson.skillId, lesson.id);
        }
        onChanged?.();
      } catch (err: any) {
        setError(err?.message || String(err));
      } finally {
        setBusyId(null);
      }
    },
    [projectId, onChanged],
  );

  if (!lessons.length) return null;

  return (
    <div
      className="mb-4 rounded-xl border border-gray-800 bg-gray-900/40"
      data-testid="learned-lessons-section"
    >
      <div className="px-4 pt-3 pb-2 flex items-center gap-2">
        <BookOpen size={14} className="text-emerald-400" />
        <h4 className="text-sm font-medium text-gray-200">
          Learned lessons{' '}
          <span className="text-gray-500 font-normal">
            ({lessons.length - retiredCount} active)
          </span>
        </h4>
        {retiredCount > 0 && (
          <button
            type="button"
            onClick={() => setShowRetired((v) => !v)}
            className="ml-auto text-[11px] text-gray-400 hover:text-gray-200"
            data-testid="toggle-retired-lessons"
          >
            {showRetired ? 'Hide retired' : `Show retired (${retiredCount})`}
          </button>
        )}
      </div>
      {error && (
        <p role="alert" className="px-4 pb-2 text-xs text-red-400 break-words">
          {error}
        </p>
      )}
      {bySkill.map(([skillId, group]) => (
        <div key={skillId} className="border-t border-gray-800/70">
          <p className="px-4 pt-2 text-[10px] font-medium text-gray-400 font-mono">
            {group[0]!.skillName || skillId}
          </p>
          {group.map((lesson) => {
            const merges = lesson.history.filter((h) => h.action === 'merged').length;
            const retired = lesson.status === 'retired';
            return (
              <div
                key={lesson.id}
                className={`px-4 py-2 ${retired ? 'opacity-60' : ''}`}
                data-testid={`lesson-${lesson.id}`}
              >
                <p className="text-xs text-gray-200 whitespace-pre-wrap break-words">
                  {lesson.text}
                </p>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-gray-500">
                  <span className="font-mono">{lesson.id}</span>
                  <span
                    className="inline-flex items-center gap-0.5 text-emerald-400/80"
                    title="Helpful"
                  >
                    <ThumbsUp size={9} /> {lesson.helpful}
                  </span>
                  <span
                    className="inline-flex items-center gap-0.5 text-red-400/80"
                    title="Harmful"
                  >
                    <ThumbsDown size={9} /> {lesson.harmful}
                  </span>
                  <span title="Finalize runs credited to this lesson">
                    {lesson.helpful + lesson.harmful} credited{' '}
                    {lesson.helpful + lesson.harmful === 1 ? 'run' : 'runs'}
                  </span>
                  {lesson.review?.flagged && !retired && (
                    <span
                      className="rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-px text-amber-300"
                      title={lessonReviewTitle(lesson)}
                      data-testid={`lesson-review-${lesson.id}`}
                    >
                      Review this lesson
                    </span>
                  )}
                  <span>{ORIGIN_LABEL[lesson.origin] ?? lesson.origin}</span>
                  <span>{formatDateTime(lesson.createdAt, { dateStyle: 'short' })}</span>
                  {merges > 0 && <span>merged {merges}x</span>}
                  {retired && <span className="text-amber-400/80">retired</span>}
                  {lesson.sessionId && onOpenSession ? (
                    <button
                      type="button"
                      onClick={() =>
                        onOpenSession({ sessionId: lesson.sessionId!, agentId: lesson.agentId })
                      }
                      className="text-indigo-400 hover:text-indigo-300"
                    >
                      source session
                    </button>
                  ) : null}
                  {canManage && (
                    <button
                      type="button"
                      disabled={busyId === lesson.id}
                      onClick={() => setStatus(lesson, retired ? 'restore' : 'retire')}
                      className="ml-auto inline-flex items-center gap-1 rounded border border-gray-700 px-2 py-0.5 text-[10px] text-gray-300 hover:bg-gray-800 disabled:opacity-40"
                      data-testid={`${retired ? 'restore' : 'retire'}-lesson-${lesson.id}`}
                    >
                      {busyId === lesson.id ? (
                        <Loader2 size={10} className="animate-spin" />
                      ) : retired ? (
                        <RotateCcw size={10} />
                      ) : (
                        <Archive size={10} />
                      )}
                      {retired ? 'Restore' : 'Retire'}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}
