import { useCallback, useState } from 'react';
import { useLoaded, type ListedProject } from './useProjectAutonomy.js';
import {
  DEFAULT_SOURCE_PERIOD,
  sourcePeriod,
  type ProjectAcquisitionWire,
  type SourcePeriod,
} from '../utils/projectAcquisition.js';

/**
 * Where visitors of a project created with the self-running option come from, and the
 * period people look at. Asks for nothing on any other project. `load` must keep its
 * identity between renders.
 */
export function useProjectAcquisition(
  load: (
    projectId: string,
    period: { from: string; to: string },
  ) => Promise<ProjectAcquisitionWire>,
  project: ListedProject | null | undefined,
  revision: unknown,
) {
  const [period, setPeriod] = useState<SourcePeriod>(DEFAULT_SOURCE_PERIOD);
  const read = useCallback((id: string) => load(id, sourcePeriod(period)), [load, period]);
  const { data, failed, reload } = useLoaded(read, project, revision);
  return { period, setPeriod, sources: data, failed, reload };
}
