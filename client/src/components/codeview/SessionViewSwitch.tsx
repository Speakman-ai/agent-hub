import { PROJECT_VIEWS, type ProjectView } from '@shared/utils/projectDestinations';
import { formatShortcut } from '../../utils/shortcuts';
import type { SessionView } from './sessionViews';

/**
 * Chat | Code | Board | Epics for the selected project and session. Code is disabled
 * only when this window cannot show the session's code (a desktop session on
 * another machine, an app too old to host it); with no session selected it
 * opens the pick-a-session page.
 */
export default function SessionViewSwitch({
  view,
  onChange,
  codeOffered = true,
  codeDisabledReason = null,
}: {
  view: ProjectView | SessionView | null;
  onChange: (view: ProjectView) => void;
  codeOffered?: boolean;
  codeDisabledReason?: string | null;
}) {
  return (
    <div
      role="group"
      aria-label="Project view"
      className="inline-flex flex-shrink-0 items-center rounded-md border border-gh-border bg-gh-subtle p-0.5 text-[12px]"
      data-testid="code-view-toggle"
    >
      {PROJECT_VIEWS.map(({ id, label }, index) => {
        const disabled = id === 'code' && !codeOffered;
        return (
          <button
            key={id}
            type="button"
            aria-pressed={view === id}
            disabled={disabled}
            title={
              disabled
                ? (codeDisabledReason ?? undefined)
                : `${label} (${formatShortcut(`Mod+${index + 1}`)})`
            }
            onClick={() => onChange(id)}
            className={`rounded px-2 py-0.5 sm:px-2.5 disabled:cursor-not-allowed disabled:opacity-50 ${
              view === id ? 'bg-gh-overlay text-gh-fg' : 'text-gh-muted hover:text-gh-fg'
            }`}
            data-testid={`code-view-toggle-${id}`}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}
