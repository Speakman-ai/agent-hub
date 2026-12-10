import { useEffect, useRef, useState } from 'react';
import { ArrowLeftRight, ChevronDown, Loader2 } from 'lucide-react';
import {
  NO_MOVE_MACHINE_HINT,
  sessionMoveBlock,
  sessionMoveBody,
  sessionMoveTargets,
  type SessionMoveSession,
  type SessionMoveTarget,
} from '@shared/utils/sessionMove';
import { isDesktopRunSession } from '@shared/utils/desktopRunSession';
import type { SectionRunner } from '@shared/utils/sessionRunSections';
import { api } from '../utils/api';
import { clientMachineId } from '../utils/clientMachine';

const BUTTON =
  'inline-flex flex-shrink-0 items-center gap-1 rounded-md border border-gray-700 bg-gray-800 px-2 py-0.5 text-[11px] text-gray-300 hover:border-gray-600 hover:bg-gray-700 hover:text-white disabled:opacity-50 disabled:hover:bg-gray-800';

const MOVE_HINT =
  'Commit your work first: only committed changes move. The session keeps its transcript, cards and Finalize.';

const defaultLoadRunners = (projectId: string) => api.getProjectDesktopRunners(projectId);

type Props = {
  session: (SessionMoveSession & { id?: string | null }) | null | undefined;
  projectId: string | null | undefined;
  currentUserId: string | null;
  /** False where sessions cannot leave this server (a desktop project not linked to a Hub). */
  available?: boolean;
  showToast?: (message: string, kind?: string, ms?: number) => void;
  /** Overrides for tests. */
  machineId?: string | null;
  loadRunners?: (projectId: string) => Promise<{ runners: SectionRunner[] }>;
  move?: typeof api.moveSession;
};

/**
 * Move the session between Cloud and one of the owner's computers. A
 * desktop-run session offers Cloud; a Hub session lists the owner's
 * connected computers that have this project linked, loaded when opened.
 */
export default function SessionMoveButton({
  session,
  projectId,
  currentUserId,
  available = true,
  showToast,
  machineId,
  loadRunners = defaultLoadRunners,
  move = api.moveSession,
}: Props) {
  const [open, setOpen] = useState(false);
  const [runners, setRunners] = useState<SectionRunner[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const rootRef = useRef<HTMLSpanElement | null>(null);
  const sessionId = session?.id ?? null;
  const onMachine = isDesktopRunSession(session);

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  useEffect(() => {
    if (!open || onMachine || !projectId) return undefined;
    let cancelled = false;
    setLoadError(null);
    loadRunners(projectId)
      .then((res) => {
        if (!cancelled) setRunners(res.runners ?? []);
      })
      .catch((err) => {
        if (!cancelled) {
          setRunners([]);
          setLoadError(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open, onMachine, projectId, loadRunners]);

  if (!available || !sessionId || sessionMoveBlock(session, currentUserId)) return null;

  const here = machineId !== undefined ? machineId : clientMachineId();
  const targets = sessionMoveTargets(session, {
    viewerUserId: currentUserId,
    runners: runners ?? [],
    clientMachineId: here,
  });

  const onPick = async (target: SessionMoveTarget) => {
    setOpen(false);
    setBusy(true);
    try {
      const res = await move(sessionId, sessionMoveBody(target));
      showToast?.(res.message, 'info');
    } catch (err) {
      showToast?.(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusy(false);
    }
  };

  if (onMachine) {
    return (
      <button
        type="button"
        className={BUTTON}
        disabled={busy}
        onClick={() => void onPick(targets[0] ?? { kind: 'cloud', label: 'Move to Cloud' })}
        title={`Run this session on the Hub instead. ${MOVE_HINT}`}
        data-testid="session-move-to-cloud"
      >
        {busy ? <Loader2 size={11} className="animate-spin" /> : <ArrowLeftRight size={11} />}
        Move to Cloud
      </button>
    );
  }

  return (
    <span className="relative inline-flex" ref={rootRef} data-testid="session-move">
      <button
        type="button"
        className={BUTTON}
        disabled={busy}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title={`Run this session on one of your computers instead. ${MOVE_HINT}`}
        data-testid="session-move-toggle"
      >
        {busy ? <Loader2 size={11} className="animate-spin" /> : <ArrowLeftRight size={11} />}
        Move to computer
        <ChevronDown size={11} />
      </button>
      {open && (
        <div
          role="menu"
          className="absolute left-0 top-full z-40 mt-1 w-64 rounded-lg border border-gray-700 bg-gray-950 p-1 shadow-xl"
          data-testid="session-move-menu"
        >
          {runners === null ? (
            <p className="px-2 py-1.5 text-[11px] text-gray-400">Looking for your computers…</p>
          ) : targets.length === 0 ? (
            <p className="px-2 py-1.5 text-[11px] text-gray-400" data-testid="session-move-none">
              {loadError ?? NO_MOVE_MACHINE_HINT}
            </p>
          ) : (
            targets.map((t) => (
              <button
                key={t.kind === 'machine' ? t.machineId : 'cloud'}
                type="button"
                role="menuitem"
                onClick={() => void onPick(t)}
                className="block w-full truncate rounded px-2 py-1.5 text-left text-xs text-gray-200 hover:bg-gray-800"
                data-testid={`session-move-target-${t.kind === 'machine' ? t.machineId : 'cloud'}`}
              >
                {t.label}
              </button>
            ))
          )}
        </div>
      )}
    </span>
  );
}
