import { useCallback, useEffect, useRef } from 'react';
import { noteProjectChoice } from '../utils/startupHubProject';

/**
 * Counts every change of the shown project as the person's choice
 * (`noteProjectChoice`), whatever path made it: the picker, a notification,
 * a dashboard or Organizations link. The app's own opens (the launch choice,
 * the reopen of a pending Hub project) call `expectAutomatedChange` before
 * applying, so the change they cause is not counted. The first project shown
 * after load is not a choice either.
 */
export function useProjectChoiceObserver(shownProjectId: string | null): () => void {
  const previousRef = useRef<string | null>(null);
  const automatedRef = useRef(false);

  useEffect(() => {
    const previous = previousRef.current;
    previousRef.current = shownProjectId;
    if (!previous || !shownProjectId || previous === shownProjectId) return;
    if (automatedRef.current) return;
    noteProjectChoice();
  }, [shownProjectId]);

  // Runs after the effect above on every commit: an automated change counts
  // for the commit it was applied in, not for a later one.
  useEffect(() => {
    automatedRef.current = false;
  });

  return useCallback(() => {
    automatedRef.current = true;
  }, []);
}
