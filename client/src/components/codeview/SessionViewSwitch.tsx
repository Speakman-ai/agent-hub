import { PROJECT_VIEWS, type ProjectView } from '@shared/utils/projectDestinations';
import { formatShortcut } from '../../utils/shortcuts';
import type { SessionView } from './sessionViews';

/**
 * Hub | Chat | Code | Board | Repository. Hub opens the personal destinations; the
 * rest act on the selected project and session (shown only with a project). Code is disabled
 * only when this window cannot show the session's code (a desktop session on
 * another machine, an app too old to host it); with no session selected it
 * opens the pick-a-session page.
 */
// Short labels below md, so Hub and every project view fit beside the project picker and session picker.
const PHONE_LABELS: Partial<Record<ProjectView, string>> = { repo: 'Repo' };

export default function SessionViewSwitch({
  view,
  onChange,
  codeOffered = true,
  codeDisabledReason = null,
  hasProject = true,
  hubActive = false,
  onOpenHub,
  badges,
}: {
  view: ProjectView | SessionView | null;
  onChange: (view: ProjectView) => void;
  codeOffered?: boolean;
  codeDisabledReason?: string | null;
  hasProject?: boolean;
  /** A Hub pane is on screen; no project view is marked then. */
  hubActive?: boolean;
  onOpenHub?: () => void;
  /** Count drawn on a view's button, e.g. open pull requests on Repository. Hidden at 0. */
  badges?: Partial<Record<ProjectView, number>>;
}) {
  const btn = (active: boolean) =>
    `rounded px-1.5 py-0.5 md:px-2 lg:px-2.5 disabled:cursor-not-allowed disabled:opacity-50 ${
      active ? 'bg-gh-overlay text-gh-fg' : 'text-gh-muted hover:text-gh-fg'
    }`;
  return (
    <div
      role="group"
      aria-label="Project view"
      className="inline-flex flex-shrink-0 items-center rounded-md border border-gh-border bg-gh-subtle p-0.5 text-[12px]"
      data-testid="code-view-toggle"
    >
      {onOpenHub && (
        <button
          type="button"
          aria-pressed={hubActive}
          title="Hub"
          onClick={onOpenHub}
          className={btn(hubActive)}
          data-testid="code-view-toggle-hub"
        >
          Hub
        </button>
      )}
      {(hasProject ? PROJECT_VIEWS : []).map(({ id, label }, index) => {
        const disabled = id === 'code' && !codeOffered;
        const active = !hubActive && view === id;
        const badge = badges?.[id] ?? 0;
        return (
          <button
            key={id}
            type="button"
            aria-pressed={active}
            disabled={disabled}
            title={
              disabled
                ? (codeDisabledReason ?? undefined)
                : `${label} (${formatShortcut(`Mod+${index + 1}`)})${
                    id === 'repo' && badge > 0
                      ? ` · ${badge} open pull request${badge === 1 ? '' : 's'}`
                      : ''
                  }`
            }
            onClick={() => onChange(id)}
            className={btn(active)}
            data-testid={`code-view-toggle-${id}`}
            aria-label={PHONE_LABELS[id] ? label : undefined}
          >
            {PHONE_LABELS[id] ? (
              <>
                <span className="md:hidden">{PHONE_LABELS[id]}</span>
                <span className="hidden md:inline">{label}</span>
              </>
            ) : (
              label
            )}
            {badge > 0 && (
              <span
                className="ml-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-blue-500 px-1 align-middle text-[10px] font-bold leading-none text-white"
                data-testid={`code-view-toggle-${id}-badge`}
                aria-label={id === 'repo' ? `${badge} open pull requests` : undefined}
              >
                {badge > 99 ? '99+' : badge}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
