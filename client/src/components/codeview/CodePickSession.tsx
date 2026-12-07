import { useEffect, useRef } from 'react';
import { CodeXml } from 'lucide-react';
import { SessionPickList, type PickerSession } from '../SessionPicker';

/** The Code view with no session selected: pick one of the project's sessions. */
export default function CodePickSession({
  projectId,
  agentIds,
  projectName,
  sessions,
  onSelect,
  onNewSession,
  onLoadSessions,
}: {
  projectId: string;
  /**
   * The project's agents. Loading follows them, not the page's mount: on a
   * cold load the route renders before projects (and so agents) arrive.
   */
  agentIds: string[];
  projectName?: string | null;
  sessions: PickerSession[];
  onSelect: (session: PickerSession) => void;
  onNewSession?: () => void;
  onLoadSessions?: () => void;
}) {
  const load = useRef(onLoadSessions);
  load.current = onLoadSessions;
  const agentKey = agentIds.join(',');
  useEffect(() => {
    if (agentKey) load.current?.();
  }, [projectId, agentKey]);
  return (
    <div
      className="flex flex-1 items-start justify-center overflow-y-auto p-6"
      data-testid="code-pick-session"
    >
      <div className="w-full max-w-lg rounded-lg border border-gh-border bg-gh-subtle py-4">
        <div className="mb-3 flex items-center gap-2 px-4">
          <CodeXml size={18} className="text-gh-muted" />
          <div>
            <h2 className="text-[15px] font-semibold text-gh-fg">Pick a session</h2>
            <p className="text-[12px] text-gh-muted">
              Code shows the files a session changed
              {projectName ? ` in ${projectName}` : ''}. Choose one to open it.
            </p>
          </div>
        </div>
        <SessionPickList
          sessions={sessions}
          activeSessionId={null}
          onSelect={onSelect}
          onNewSession={onNewSession}
        />
      </div>
    </div>
  );
}
