import { useEffect, useState } from 'react';
import type { PipelineItemsTarget, PipelineRange } from '../utils/pipelineFigures.js';
import { pipelineSince } from '../utils/pipelineFigures.js';
import type {
  PipelineBucket,
  PipelineItems,
  PipelineMetrics,
  PipelineStatsWithMetrics,
} from '../utils/pipelineMetrics.js';

export interface PipelineMetricsApi {
  getProjectPipelineStats: (
    projectId: string,
    query: { since: string; bucket: PipelineBucket },
  ) => Promise<PipelineStatsWithMetrics>;
}

export interface PipelineItemsApi {
  getProjectPipelineItems: (
    projectId: string,
    target: PipelineItemsTarget,
    window: PipelineMetrics['window'],
  ) => Promise<PipelineItems>;
}

const messageOf = (err: unknown, fallback: string): string =>
  err instanceof Error && err.message ? err.message : fallback;

/** The pipeline stats of a project for the window a person picked. */
export function usePipelineMetrics(projectId: string, api: PipelineMetricsApi) {
  const [range, setRange] = useState<PipelineRange>('90');
  const [bucket, setBucket] = useState<PipelineBucket>('month');
  const [data, setData] = useState<PipelineStatsWithMetrics | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The numbers shown are of an earlier choice until this is false. */
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    setLoading(true);
    api
      .getProjectPipelineStats(projectId, { since: pipelineSince(range, new Date()), bucket })
      .then((res) => {
        if (!cancelled) setData(res);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setData(null);
        setError(messageOf(err, 'Failed to load pipeline'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, projectId, range, bucket]);

  return { data, error, loading, range, setRange, bucket, setBucket };
}

/** What is behind one figure. */
export function usePipelineItems(
  projectId: string,
  target: PipelineItemsTarget,
  window: PipelineMetrics['window'],
  api: PipelineItemsApi,
) {
  const [list, setList] = useState<PipelineItems | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setList(null);
    setError(null);
    api
      .getProjectPipelineItems(projectId, target, window)
      .then((res) => {
        if (!cancelled) setList(res);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(messageOf(err, 'Failed to load the list'));
      });
    return () => {
      cancelled = true;
    };
  }, [api, projectId, target, window]);

  return { list, error };
}
