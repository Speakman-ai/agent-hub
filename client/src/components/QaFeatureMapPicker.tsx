import { useEffect, useState } from 'react';
import { AlertCircle, Loader2 } from 'lucide-react';
import {
  FEATURE_MAP_RELATIVE_PATH,
  featureToQaCase,
  type FeatureEntry,
  type FeatureMapError,
  type FeatureQaCaseDraft,
} from '@shared/utils/featureMap';
import { api } from '../utils/api';
import Checkbox from './Checkbox';

/** Lists the project's feature map with checkboxes; confirming hands back one QA case draft per pick. */
export default function QaFeatureMapPicker({
  projectId,
  busy,
  onConfirm,
  onCancel,
}: {
  projectId: string;
  busy: boolean;
  /** Resolves to how many of the drafts were saved, in the order given. */
  onConfirm: (drafts: FeatureQaCaseDraft[]) => Promise<number>;
  onCancel: () => void;
}) {
  const [features, setFeatures] = useState<FeatureEntry[] | null>(null);
  const [mapError, setMapError] = useState<FeatureMapError | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  useEffect(() => {
    let live = true;
    setFeatures(null);
    setMapError(null);
    setLoadError(null);
    setSelected(new Set());
    api.getFeatureMap(projectId).then(
      (res) => {
        if (!live) return;
        setFeatures(res.features);
        setMapError(res.error);
      },
      (err: unknown) => {
        if (!live) return;
        setFeatures([]);
        setLoadError(err instanceof Error ? err.message : String(err));
      },
    );
    return () => {
      live = false;
    };
  }, [projectId]);

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const confirm = async () => {
    if (!features) return;
    const chosen = features.filter((f) => selected.has(f.id));
    const added = await onConfirm(chosen.map(featureToQaCase));
    // Drop the saved ones so a retry after a partial failure cannot duplicate them.
    if (added > 0) {
      const saved = new Set(chosen.slice(0, added).map((f) => f.id));
      setSelected((prev) => new Set([...prev].filter((id) => !saved.has(id))));
    }
  };

  let body;
  if (features === null) {
    body = (
      <div className="flex items-center gap-2 text-xs text-gray-400">
        <Loader2 size={12} className="animate-spin" />
        Loading feature map...
      </div>
    );
  } else if (features.length === 0) {
    const message =
      loadError ??
      (mapError
        ? `${mapError.message}${mapError.line !== null ? ` (line ${mapError.line})` : ''}`
        : null);
    body = message ? (
      <div
        data-testid="qa-feature-map-error"
        className="flex items-start gap-1.5 text-xs text-red-300"
      >
        <AlertCircle size={12} className="mt-0.5 shrink-0" />
        <span>{message}</span>
      </div>
    ) : (
      <div data-testid="qa-feature-map-empty" className="text-xs text-gray-500">
        No features in <code className="font-mono">{FEATURE_MAP_RELATIVE_PATH}</code> yet. Add them
        under project settings.
      </div>
    );
  } else {
    body = (
      <ul className="flex max-h-64 flex-col gap-1 overflow-y-auto">
        {features.map((f) => (
          <li key={f.id}>
            <label
              className="flex cursor-pointer items-center gap-2 text-sm"
              data-testid={`qa-feature-map-option-${f.id}`}
            >
              <Checkbox
                checked={selected.has(f.id)}
                onChange={() => toggle(f.id)}
                aria-label={f.name}
              />
              <span className="text-gray-100">{f.name}</span>
              {f.route && <span className="font-mono text-xs text-gray-500">{f.route}</span>}
            </label>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <div
      className="flex flex-col gap-2 rounded-lg border border-gray-800 p-3"
      data-testid="qa-feature-map-picker"
    >
      <div className="text-xs font-medium text-gray-300">Add from feature map</div>
      {body}
      <div className="flex items-center gap-2">
        <button
          type="button"
          data-testid="qa-feature-map-confirm"
          onClick={confirm}
          disabled={busy || selected.size === 0}
          className="rounded-md bg-blue-600 px-2.5 py-1 text-xs text-white hover:bg-blue-500 disabled:opacity-60"
        >
          {selected.size > 1 ? `Add ${selected.size} cases` : 'Add case'}
        </button>
        <button
          type="button"
          data-testid="qa-feature-map-cancel"
          onClick={onCancel}
          className="text-xs text-gray-400 hover:text-gray-200"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}
