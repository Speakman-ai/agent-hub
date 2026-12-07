import { useEffect, useState, type ReactNode } from 'react';
import { Plus, Target } from 'lucide-react';
import { createUseSessionRunSections } from '@shared/hooks/useSessionRunSections';
import {
  sessionRunSections,
  type SectionSession,
  type SessionRunSection,
  type SectionCreateOptions,
} from '@shared/utils/sessionRunSections';
import { api } from '../utils/api';
import { clientMachineId } from '../utils/clientMachine';
import { isDesktopLocalUi } from '../utils/codeMode';

const useSessionRunSections = createUseSessionRunSections({ useState, useEffect });

export default function ProjectSessionSections({
  project,
  sessions,
  scopeKey,
  refreshKey,
  agentId,
  onNewSession,
  onNavigate,
  children,
}: {
  project: { id: string; remoteLink?: { gateway?: boolean } };
  sessions: SectionSession[];
  scopeKey: string;
  refreshKey?: unknown;
  agentId?: string;
  onNewSession: (agentId: string, options?: SectionCreateOptions) => unknown;
  onNavigate: (view: string) => void;
  children: (
    section: SessionRunSection,
    first: boolean,
    create: (agentId: string) => void,
  ) => ReactNode;
}) {
  const localOnly = isDesktopLocalUi() && !project.remoteLink?.gateway;
  const [boardTick, setBoardTick] = useState(0);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = (event: Event) => {
      if ((event as CustomEvent).detail?.projectId !== project.id) return;
      clearTimeout(timer);
      timer = setTimeout(() => setBoardTick((n) => n + 1), 150);
    };
    window.addEventListener('kanban_update', update);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('kanban_update', update);
    };
  }, [project.id]);
  const data = useSessionRunSections(
    api,
    project.id,
    localOnly,
    scopeKey,
    `${refreshKey}:${boardTick}`,
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const sections = sessionRunSections({
    ...data,
    sessions,
    localOnly,
    clientMachineId: clientMachineId(),
  });
  return (
    <>
      {error && (
        <p role="alert" className="px-2 text-xs text-amber-400">
          {error}
        </p>
      )}
      {sections.map((section, index) => {
        const create = async (id: string) => {
          if (busy) return;
          if (section.blockedReason) {
            setError(section.blockedReason);
            return;
          }
          setBusy(true);
          setError(null);
          try {
            if (section.createOptions.runner) await onNewSession(id, section.createOptions);
            else await onNewSession(id);
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not create session.');
          } finally {
            setBusy(false);
          }
        };
        return (
          <section
            key={section.key}
            aria-label={section.label}
            data-testid={`session-section-${project.id}-${section.key}`}
          >
            <div className="flex items-center gap-2 px-2 pt-2 text-xs font-semibold text-gray-400">
              <span className="flex-1 truncate">{section.label}</span>
              {agentId && (
                <button
                  type="button"
                  disabled={busy}
                  aria-label={`New session in ${section.label}`}
                  title={section.blockedReason || `New session in ${section.label}`}
                  onClick={() => void create(agentId)}
                  className="p-1 rounded hover:bg-gray-800 hover:text-white disabled:opacity-40"
                >
                  <Plus size={14} />
                </button>
              )}
            </div>
            {section.blockedReason && (
              <p className="px-2 pb-1 text-[11px] text-gray-500">{section.blockedReason}</p>
            )}
            {section.epics.map((epic) => (
              <button
                key={epic.id}
                type="button"
                onClick={() => onNavigate(`epic:${project.id}:${epic.id}`)}
                className="flex w-full items-center gap-2 px-3 py-1 text-xs text-gray-400 hover:text-white"
              >
                <Target size={12} />
                <span className="truncate">{epic.name}</span>
                {epic.run_target_wait && (
                  <span className="text-amber-400">{epic.run_target_wait}</span>
                )}
              </button>
            ))}
            {children(section, index === 0, (id) => void create(id))}
          </section>
        );
      })}
    </>
  );
}
