import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type {
  ProjectDestination,
  ProjectDestinationGroup,
} from '@shared/utils/projectDestinations';

/** Count badge for a project page (open pulls, unread issues, pending lessons). */
export type DestinationBadge = { count: number; tone: 'blue' | 'red' | 'amber'; title?: string };

/** Every project page outside the top bar's Chat | Code | Board | Epics switch. */
export interface SidebarProjectPagesModel {
  projectId: string;
  groups: ProjectDestinationGroup[];
  isActive: (entry: ProjectDestination) => boolean;
  badge?: (entry: ProjectDestination) => DestinationBadge | null;
  onOpen: (entry: ProjectDestination) => void;
}

const BADGE_TONE = { blue: 'bg-blue-500', red: 'bg-red-500', amber: 'bg-amber-500' } as const;
const STORAGE_KEY = 'sidebarProjectPageGroups';

/** Groups the user opened, by group key. A group is collapsed until opened. */
function readOpenGroups(): Record<string, boolean> {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export default function SidebarProjectPages({ pages }: { pages: SidebarProjectPagesModel }) {
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>(readOpenGroups);
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(openGroups));
    } catch {
      // Storage full or blocked: the choice lasts for this page load only.
    }
  }, [openGroups]);

  const isOpen = (group: ProjectDestinationGroup) =>
    // The group holding the open page stays expanded so it is visible.
    !!openGroups[group.key] || group.entries.some(pages.isActive);
  const badgeOf = (entry: ProjectDestination) => {
    const badge = pages.badge?.(entry) ?? null;
    return badge && badge.count > 0 ? badge : null;
  };
  // Pages with a badge stay reachable while their group is collapsed.
  const pinned = pages.groups
    .filter((group) => !isOpen(group))
    .flatMap((group) => group.entries.filter((entry) => badgeOf(entry)));

  const renderEntry = (entry: ProjectDestination, indent: boolean) => {
    const active = pages.isActive(entry);
    const badge = badgeOf(entry);
    return (
      <button
        key={entry.key}
        type="button"
        aria-current={active ? 'page' : undefined}
        data-testid={`sidebar-page-${entry.key}`}
        onClick={() => pages.onOpen(entry)}
        className={`mb-0.5 flex w-full items-center gap-2 rounded-lg py-1.5 ${indent ? 'pl-8' : 'pl-3'} pr-3 text-left text-xs transition-colors ${
          active
            ? 'bg-gray-800 text-white'
            : 'text-gray-500 hover:bg-gray-800/50 hover:text-gray-300'
        }`}
      >
        <span className="min-w-0 flex-1 truncate">{entry.label}</span>
        {badge && (
          <span
            title={badge.title}
            className={`ml-auto flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full px-1 text-[10px] font-bold text-white ${BADGE_TONE[badge.tone]}`}
          >
            {badge.count > 99 ? '99+' : badge.count}
          </span>
        )}
      </button>
    );
  };

  return (
    <div data-testid={`sidebar-project-pages-${pages.projectId}`}>
      {pinned.length > 0 && (
        <div data-testid="sidebar-pinned-pages" aria-label="Pages with updates">
          {pinned.map((entry) => renderEntry(entry, false))}
        </div>
      )}
      {pages.groups.map((group) => {
        const open = isOpen(group);
        return (
          <div key={group.key} role="group" aria-label={group.label}>
            <button
              type="button"
              aria-expanded={open}
              onClick={() => setOpenGroups((prev) => ({ ...prev, [group.key]: !open }))}
              data-testid={`sidebar-nav-group-${group.key}`}
              className="mb-0.5 mt-1 flex w-full items-center gap-2 rounded-lg px-3 py-1.5 text-left text-[10px] font-semibold uppercase tracking-wide text-gray-500 transition-colors hover:bg-gray-800/50 hover:text-gray-300"
            >
              {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              {group.label}
            </button>
            {open && group.entries.map((entry) => renderEntry(entry, true))}
          </div>
        );
      })}
    </div>
  );
}
