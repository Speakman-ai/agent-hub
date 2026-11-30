import {
  featureToQaCase,
  type FeatureEntry,
  type FeatureMapError,
  type FeatureQaCaseDraft,
} from '@shared/utils/featureMap';

/** Prefilled into the editor when the project has no feature map yet. */
export const FEATURE_MAP_EXAMPLE = `version: 1
features:
  - id: kanban-board
    name: Kanban board
    aliases: [board, tickets]
    route: /board
    steps:
      - Open the project
      - Click Board in the sidebar
    proof:
      - Columns for each status are visible
      - Dragging a card to another column keeps it there after reload
    paths:
      - client/src/components/Kanban/**
`;

/** Validation details from a failed save, or null when the failure was something else. */
export function featureMapSaveError(err: unknown): FeatureMapError | null {
  const body = (err as { body?: any } | null)?.body;
  if (!body || body.error !== 'feature_map_invalid') return null;
  return {
    message: typeof body.message === 'string' ? body.message : 'Invalid feature map',
    line: typeof body.line === 'number' ? body.line : null,
    path: typeof body.path === 'string' ? body.path : null,
  };
}

export function formatFeatureMapError(err: FeatureMapError): string {
  const where = [err.line != null ? `line ${err.line}` : null, err.path ? `at ${err.path}` : null]
    .filter(Boolean)
    .join(', ');
  return where ? `${err.message} (${where})` : err.message;
}

/** QA case drafts for the selected features, in feature map order. */
export function featureCasesForSelection(
  features: FeatureEntry[],
  selectedIds: ReadonlySet<string>,
): FeatureQaCaseDraft[] {
  return features.filter((f) => selectedIds.has(f.id)).map(featureToQaCase);
}
