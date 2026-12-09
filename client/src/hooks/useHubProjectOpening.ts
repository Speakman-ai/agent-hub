import { useCallback } from 'react';
import { noteProjectChoice, type StartupProject } from '../utils/startupHubProject';
import { useOpenAfterRefresh } from './useOpenAfterRefresh';
import { usePendingHubProject } from './usePendingHubProject';

/**
 * Every way the desktop app opens a Hub project that waits on its Hub: the
 * person's choice after a sign-in, and the reopen of the project an earlier
 * launch fell back from. Both refresh the project list first
 * (`useOpenAfterRefresh`). A choice by the person always wins: `acceptChoice`
 * (`noteProjectChoice`) forgets the pending project and voids opens and the
 * launch choice still in flight; it runs before any choice is scheduled or
 * applied.
 */
export function useHubProjectOpening(opts: {
  enabled: boolean;
  projects: readonly StartupProject[];
  refresh: () => Promise<unknown>;
  /** Shows the project the person chose. */
  select: (projectId: string) => void;
  /** Shows the pending project; it claims it with `takePendingHubProject`. */
  reopen: (projectId: string) => void;
}) {
  const open = useOpenAfterRefresh(opts.refresh, {
    select: opts.select,
    reopen: opts.reopen,
  });
  usePendingHubProject({
    enabled: opts.enabled,
    projects: opts.projects,
    open: (projectId) => void open(projectId, 'reopen'),
  });

  const selectAfterSignIn = useCallback(
    (projectId: string) => {
      noteProjectChoice();
      return open(projectId, 'select');
    },
    [open],
  );

  return { acceptChoice: noteProjectChoice, selectAfterSignIn };
}
