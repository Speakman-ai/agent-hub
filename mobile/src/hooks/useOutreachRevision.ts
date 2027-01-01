import { useMemo } from 'react';

/** Another object whenever outreach drafts may look different than they were loaded. */
export const useOutreachRevision = (projects: unknown, changes: number): object =>
  useMemo(() => ({ projects, changes }), [projects, changes]);
