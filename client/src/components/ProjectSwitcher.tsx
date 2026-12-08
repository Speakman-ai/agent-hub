import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { ChevronDown, Cloud, Monitor, MoreHorizontal, Plus, Search } from 'lucide-react';
import { workbenchOverlay } from './codeview/workbenchOverlay';
import ProjectIcon from './ProjectIcon';
import { api } from '../utils/api';
import { isDesktopLocalUi } from '../utils/codeMode';
import {
  hubGatewaySeedToken,
  hubGatewayState,
  seedHubGatewayStatuses,
  subscribeHubGatewayStatus,
} from '../utils/hubGatewayStatus';
import {
  EMPTY_PROJECT_GROUPS,
  UNGROUPED_LABEL,
  groupProjectsByLabel,
  moveProjectInSection,
  normalizeProjectGroups,
  projectPlace,
  renameGroupRequests,
  createProjectGroupsWriter,
  type ProjectGroupsRequest,
  type ProjectGroupsWire,
  type ProjectPlace,
} from '@shared/utils/projectSwitcher';

export interface SwitcherProjectRow {
  id: string;
  name: string;
  color?: string | null;
  icon?: string | null;
  remoteLink?: { hubUrl?: string | null; gateway?: boolean | null } | null;
}

type GroupEdit = { projectId: string; kind: 'set' | 'rename'; from: string | null; value: string };

/**
 * The one project switcher on web and desktop: search, the person's own group
 * labels (Ungrouped last), where each project lives, and a row menu to set,
 * rename or clear a project's group. Choosing a project only reports it, so the
 * caller switches in place without a reload.
 */
export default function ProjectSwitcher({
  projects,
  activeProjectId,
  onSelect,
  onAddProject,
  onSignInAgain,
  onReorder,
  desktopLocal = isDesktopLocalUi(),
  currentHost = typeof window !== 'undefined' ? window.location.host : '',
}: {
  projects: SwitcherProjectRow[];
  activeProjectId: string | null;
  onSelect: (projectId: string) => void;
  onAddProject?: () => void;
  onSignInAgain?: (project: SwitcherProjectRow) => void;
  /** Saves a new project order (every project id); adds Move up / down to each row menu. */
  onReorder?: (projectIds: string[]) => void;
  desktopLocal?: boolean;
  currentHost?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [groups, setGroups] = useState<ProjectGroupsWire>(EMPTY_PROJECT_GROUPS);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [edit, setEdit] = useState<GroupEdit | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const requestRef = useRef(0);

  useEffect(() => subscribeHubGatewayStatus(bump), []);

  // One queue for every group edit (see createProjectGroupsWriter).
  const groupsRef = useRef<ProjectGroupsWire>(EMPTY_PROJECT_GROUPS);
  const writerRef = useRef<ReturnType<typeof createProjectGroupsWriter> | null>(null);
  if (!writerRef.current) {
    writerRef.current = createProjectGroupsWriter({
      put: (body) => api.putMyProjectGroups(body),
      getGroups: () => groupsRef.current,
      reload: () => api.getMyProjectGroups(),
      onSaved: (next) => {
        groupsRef.current = next;
        setGroups(next);
      },
      onError: (err) => setError(err instanceof Error ? err.message : 'Could not save the group'),
    });
  }
  const writer = writerRef.current;

  const loadGroups = useCallback(async () => {
    const ticket = ++requestRef.current;
    const writes = writer.version();
    try {
      const next = normalizeProjectGroups(await api.getMyProjectGroups());
      // A read that overlapped an edit may predate it; the edit's answer wins.
      if (ticket !== requestRef.current || writer.pending() || writer.version() !== writes) return;
      groupsRef.current = next;
      setGroups(next);
    } catch {
      // Without labels every project shows as Ungrouped.
    }
  }, [writer]);

  useEffect(() => {
    void loadGroups();
  }, [loadGroups]);

  useEffect(() => {
    if (!open) return;
    void loadGroups();
    if (!desktopLocal) return;
    let cancelled = false;
    const token = hubGatewaySeedToken();
    api
      .listHubGatewayProjects()
      .then((body) => {
        if (!cancelled) seedHubGatewayStatuses(body.projects ?? [], token);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open, desktopLocal, loadGroups]);

  const close = useCallback(() => {
    setOpen(false);
    setQuery('');
    setMenuFor(null);
    setEdit(null);
    setError(null);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, close]);

  const placeOf = (project: SwitcherProjectRow): ProjectPlace =>
    projectPlace(project, {
      desktopLocal,
      currentHost,
      gateway: hubGatewayState(project.id),
    });

  const sections = useMemo(
    () => groupProjectsByLabel(projects, groups, query),
    [projects, groups, query],
  );
  const hasLabels = sections.some((s) => s.label !== null);
  // Reorder against the unfiltered sections so a search cannot hide a neighbour.
  const reorderTo = (projectId: string, direction: -1 | 1) => {
    if (!onReorder) return null;
    const section = groupProjectsByLabel(projects, groups).find((s) =>
      s.projects.some((p) => p.id === projectId),
    );
    return moveProjectInSection(
      projects.map((p) => p.id),
      section?.projects.map((p) => p.id) ?? [],
      projectId,
      direction,
    );
  };
  const active = projects.find((p) => p.id === activeProjectId) ?? null;

  const apply = (build: (current: ProjectGroupsWire) => ProjectGroupsRequest[]) => {
    setError(null);
    return writer.run(build);
  };

  const saveEdit = async () => {
    if (!edit) return;
    const value = edit.value.trim();
    const { projectId } = edit;
    setEdit(null);
    if (edit.kind === 'set') {
      if (value) await apply(() => [{ projectId, label: value }]);
      return;
    }
    const from = edit.from;
    if (from) await apply((current) => renameGroupRequests(current, from, value));
  };

  const choose = (projectId: string) => {
    close();
    onSelect(projectId);
  };

  const activePlace = active ? placeOf(active) : null;

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        data-testid="project-switcher"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => (open ? close() : setOpen(true))}
        className="w-full flex items-center gap-2 px-1 py-1 rounded-lg hover:bg-gray-800/50 transition-colors group"
      >
        {active ? (
          <ProjectIcon project={active} className="w-3 h-3 rounded-sm block flex-shrink-0" />
        ) : (
          <span className="w-3 h-3 flex-shrink-0" />
        )}
        <span className="flex-1 min-w-0 text-left">
          <span className="block truncate text-sm font-semibold text-gray-100">
            {active ? active.name : 'Choose a project'}
          </span>
          {activePlace && (
            <span className="block truncate text-[11px] text-gray-500">{activePlace.label}</span>
          )}
        </span>
        <ChevronDown
          size={14}
          className={`text-gray-500 group-hover:text-gray-400 transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {open && (
        <div
          {...workbenchOverlay}
          data-testid="project-switcher-menu"
          className="absolute left-0 right-0 top-full mt-1 bg-gray-800 border border-gray-700 rounded-xl shadow-xl z-50 overflow-hidden min-w-[16rem]"
        >
          <div className="flex items-center gap-2 border-b border-gray-700 px-3 py-2">
            <Search size={13} className="text-gray-500 flex-shrink-0" />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search projects"
              aria-label="Search projects"
              data-testid="project-switcher-search"
              className="flex-1 bg-transparent text-sm text-gray-100 placeholder-gray-500 outline-none"
            />
          </div>
          {error && (
            <div role="alert" className="px-3 py-1.5 text-xs text-red-300">
              {error}
            </div>
          )}
          <div className="max-h-80 overflow-y-auto py-1" role="listbox" aria-label="Projects">
            {projects.length === 0 ? (
              <div data-testid="project-switcher-empty" className="px-3 py-3 text-xs text-gray-400">
                No projects yet.
              </div>
            ) : sections.length === 0 ? (
              <div
                data-testid="project-switcher-no-match"
                className="px-3 py-3 text-xs text-gray-400"
              >
                No projects match.
              </div>
            ) : (
              sections.map((section) => (
                <div
                  key={section.label ?? '__ungrouped__'}
                  data-testid={`project-switcher-group-${section.label ?? 'ungrouped'}`}
                >
                  {hasLabels && (
                    <div className="px-3 pt-2 pb-1 text-[11px] font-semibold uppercase tracking-wide text-gray-500">
                      {section.label ?? UNGROUPED_LABEL}
                    </div>
                  )}
                  {section.projects.map((project) => {
                    const place = placeOf(project);
                    const label = groups.projects[project.id] ?? null;
                    const isActive = project.id === activeProjectId;
                    const editing = edit?.projectId === project.id ? edit : null;
                    return (
                      <div
                        key={project.id}
                        data-testid={`project-switcher-row-${project.id}`}
                        data-unavailable={place.unavailable ?? undefined}
                        className={`relative ${place.unavailable ? 'opacity-60' : ''}`}
                      >
                        <div className="flex items-center">
                          <button
                            type="button"
                            role="option"
                            aria-selected={isActive}
                            onClick={() => choose(project.id)}
                            data-testid={`project-switcher-option-${project.id}`}
                            className={`flex-1 min-w-0 flex items-center gap-2.5 px-3 py-1.5 text-sm text-left transition-colors ${
                              isActive
                                ? 'bg-gray-700/50 text-white'
                                : 'text-gray-300 hover:bg-gray-700/30 hover:text-white'
                            }`}
                          >
                            <ProjectIcon
                              project={project}
                              className="w-2.5 h-2.5 rounded-sm block flex-shrink-0"
                            />
                            <span className="flex-1 min-w-0">
                              <span className="block truncate">{project.name}</span>
                              <span
                                className="flex items-center gap-1 truncate text-[11px] text-gray-500"
                                data-testid={`project-switcher-place-${project.id}`}
                              >
                                {place.kind === 'computer' ? (
                                  <Monitor size={10} className="flex-shrink-0" />
                                ) : (
                                  <Cloud size={10} className="flex-shrink-0" />
                                )}
                                <span className="truncate">{place.reason ?? place.label}</span>
                              </span>
                            </span>
                          </button>
                          {place.unavailable && onSignInAgain && (
                            <button
                              type="button"
                              onClick={() => {
                                close();
                                onSignInAgain(project);
                              }}
                              data-testid={`project-switcher-sign-in-${project.id}`}
                              className="mr-1 flex-shrink-0 rounded-md border border-blue-800 px-1.5 py-0.5 text-[11px] text-blue-300 hover:bg-blue-950/50"
                            >
                              Sign in again
                            </button>
                          )}
                          <button
                            type="button"
                            aria-label={`Project options for ${project.name}`}
                            data-testid={`project-switcher-row-menu-${project.id}`}
                            onClick={() => {
                              setEdit(null);
                              setMenuFor(menuFor === project.id ? null : project.id);
                            }}
                            className="mr-2 flex-shrink-0 rounded p-1 text-gray-500 hover:bg-gray-700 hover:text-gray-200"
                          >
                            <MoreHorizontal size={14} />
                          </button>
                        </div>
                        {menuFor === project.id && (
                          <div
                            role="menu"
                            data-testid={`project-switcher-group-menu-${project.id}`}
                            className="mx-3 mb-1 rounded-lg border border-gray-700 bg-gray-900 py-1 text-xs"
                          >
                            <button
                              type="button"
                              role="menuitem"
                              data-testid="project-switcher-set-group"
                              onClick={() => {
                                setMenuFor(null);
                                setEdit({
                                  projectId: project.id,
                                  kind: 'set',
                                  from: label,
                                  value: label ?? '',
                                });
                              }}
                              className="block w-full px-3 py-1.5 text-left text-gray-300 hover:bg-gray-800"
                            >
                              {label ? 'Move to group' : 'Add to group'}
                            </button>
                            {([-1, 1] as const).map((direction) => {
                              const next = reorderTo(project.id, direction);
                              if (!next || !onReorder) return null;
                              return (
                                <button
                                  key={direction}
                                  type="button"
                                  role="menuitem"
                                  data-testid={`project-switcher-move-${direction < 0 ? 'up' : 'down'}`}
                                  onClick={() => {
                                    setMenuFor(null);
                                    onReorder(next);
                                  }}
                                  className="block w-full px-3 py-1.5 text-left text-gray-300 hover:bg-gray-800"
                                >
                                  {direction < 0 ? 'Move up' : 'Move down'}
                                </button>
                              );
                            })}
                            {label && (
                              <>
                                <button
                                  type="button"
                                  role="menuitem"
                                  data-testid="project-switcher-rename-group"
                                  onClick={() => {
                                    setMenuFor(null);
                                    setEdit({
                                      projectId: project.id,
                                      kind: 'rename',
                                      from: label,
                                      value: label,
                                    });
                                  }}
                                  className="block w-full px-3 py-1.5 text-left text-gray-300 hover:bg-gray-800"
                                >
                                  Rename group &quot;{label}&quot;
                                </button>
                                <button
                                  type="button"
                                  role="menuitem"
                                  data-testid="project-switcher-clear-group"
                                  onClick={() => {
                                    setMenuFor(null);
                                    void apply(() => [{ projectId: project.id, label: null }]);
                                  }}
                                  className="block w-full px-3 py-1.5 text-left text-gray-300 hover:bg-gray-800"
                                >
                                  Remove from group
                                </button>
                              </>
                            )}
                          </div>
                        )}
                        {editing && (
                          <form
                            className="mx-3 mb-1 flex items-center gap-1"
                            onSubmit={(e) => {
                              e.preventDefault();
                              void saveEdit();
                            }}
                          >
                            <input
                              autoFocus
                              value={editing.value}
                              list={editing.kind === 'set' ? 'project-switcher-labels' : undefined}
                              onChange={(e) => setEdit({ ...editing, value: e.target.value })}
                              aria-label={editing.kind === 'set' ? 'Group name' : 'New group name'}
                              placeholder="Group name"
                              data-testid="project-switcher-group-input"
                              className="min-w-0 flex-1 rounded-md border border-gray-600 bg-gray-900 px-2 py-1 text-xs text-gray-100 outline-none focus:border-blue-500"
                            />
                            <button
                              type="submit"
                              data-testid="project-switcher-group-save"
                              className="rounded-md bg-blue-600 px-2 py-1 text-xs text-white hover:bg-blue-500"
                            >
                              Save
                            </button>
                          </form>
                        )}
                      </div>
                    );
                  })}
                </div>
              ))
            )}
            <datalist id="project-switcher-labels">
              {groups.labels.map((l) => (
                <option key={l} value={l} />
              ))}
            </datalist>
          </div>
          {onAddProject && (
            <div className="border-t border-gray-700">
              <button
                type="button"
                data-testid="project-switcher-add"
                onClick={() => {
                  close();
                  onAddProject();
                }}
                className="w-full flex items-center gap-2 px-3 py-2 text-xs text-gray-300 hover:text-white hover:bg-gray-700/30 transition-colors"
              >
                <Plus size={12} />
                Add project
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
