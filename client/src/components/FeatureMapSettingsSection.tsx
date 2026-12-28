import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, ListChecks, Loader2, Save } from 'lucide-react';
import {
  FEATURE_MAP_RELATIVE_PATH,
  type FeatureEntry,
  type FeatureMapError,
} from '@shared/utils/featureMap';
import { api } from '../utils/api';

export const FEATURE_MAP_EXAMPLE = `# Feature map: features named the way users talk about them.
# Agents look entries up by name or alias to find the route, steps, and proof.
version: 1
features:
  - id: kanban-board
    name: Kanban board
    aliases: [board, cards]
    route: /board
    steps:
      - Open the board from the sidebar
      - Drag a card to another column
    proof:
      - The card shows in the new column after a reload
    paths:
      - client/src/components/Kanban*
`;

/** Pull `{message, line, path}` out of a rejected PUT, falling back to the error message. */
export function featureMapSaveError(err: unknown): FeatureMapError {
  const body = (err as { body?: unknown } | null)?.body as
    | { error?: unknown; message?: unknown; line?: unknown; path?: unknown }
    | null
    | undefined;
  if (body && body.error === 'feature_map_invalid') {
    return {
      message: typeof body.message === 'string' ? body.message : 'Invalid feature map',
      line: typeof body.line === 'number' ? body.line : null,
      path: typeof body.path === 'string' ? body.path : null,
    };
  }
  return { message: err instanceof Error ? err.message : String(err), line: null, path: null };
}

function ErrorLine({ error, testId }: { error: FeatureMapError; testId: string }) {
  const where = [
    error.line !== null ? `line ${error.line}` : null,
    error.path ? `at ${error.path}` : null,
  ]
    .filter(Boolean)
    .join(', ');
  return (
    <div
      data-testid={testId}
      className="flex items-start gap-1.5 rounded border border-red-900/60 bg-red-950/30 px-2 py-1.5 text-xs text-red-300"
    >
      <AlertCircle size={12} className="mt-0.5 shrink-0" />
      <span>
        {error.message}
        {where && <span className="text-red-400/80"> ({where})</span>}
      </span>
    </div>
  );
}

/** Project settings editor for the repo's `.agent-hub/features.yaml`. */
export default function FeatureMapSettingsSection({ projectId }: { projectId: string }) {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [exists, setExists] = useState(false);
  const [features, setFeatures] = useState<FeatureEntry[]>([]);
  const [parseError, setParseError] = useState<FeatureMapError | null>(null);
  const [content, setContent] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<FeatureMapError | null>(null);
  // The text that last reached disk; "Saved" shows only while the editor still matches it.
  const [savedContent, setSavedContent] = useState<string | null>(null);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    setLoading(true);
    setLoadError(null);
    try {
      const res = await api.getFeatureMap(projectId);
      if (mine !== seq.current) return;
      setExists(res.exists);
      setFeatures(res.features);
      setParseError(res.error);
      setContent(res.exists && res.content !== null ? res.content : FEATURE_MAP_EXAMPLE);
    } catch (err) {
      if (mine !== seq.current) return;
      setLoadError(err instanceof Error ? err.message : String(err));
      setFeatures([]);
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    setSaveError(null);
    setSavedContent(null);
    void load();
  }, [load]);

  const save = async () => {
    const submitted = content;
    setSaving(true);
    setSaveError(null);
    setSavedContent(null);
    try {
      const res = await api.putFeatureMap(projectId, submitted);
      setFeatures(res.features);
      setParseError(null);
      setExists(true);
      setSavedContent(submitted);
    } catch (err) {
      setSaveError(featureMapSaveError(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-3" data-testid={`feature-map-settings-${projectId}`}>
      <div>
        <h5 className="mb-1 flex items-center gap-1.5 text-xs font-medium text-gray-300">
          <ListChecks size={12} /> Feature map
        </h5>
        <p className="text-xs text-gray-500">
          Features named from the user&apos;s point of view, each with the route to open, the steps
          a user takes, and the proof that it works. Stored in the repo at{' '}
          <code className="font-mono">{FEATURE_MAP_RELATIVE_PATH}</code>. Agents look entries up by
          name when asked to check or test a feature, and Finalize QA reads it to write its cases.
        </p>
      </div>

      {loading ? (
        <div className="flex items-center gap-2 py-2 text-xs text-gray-400">
          <Loader2 size={12} className="animate-spin" />
          Loading feature map...
        </div>
      ) : loadError ? (
        <ErrorLine
          testId="feature-map-load-error"
          error={{ message: loadError, line: null, path: null }}
        />
      ) : (
        <>
          {parseError && <ErrorLine testId="feature-map-parse-error" error={parseError} />}
          {!exists && (
            <p className="text-xs text-gray-500" data-testid="feature-map-missing">
              No feature map yet. The editor below holds an example to start from.
            </p>
          )}
          {features.length > 0 && (
            <div className="overflow-x-auto rounded-lg border border-gray-800">
              <table className="w-full text-left text-xs" data-testid="feature-map-list">
                <thead className="border-b border-gray-800 text-gray-500">
                  <tr>
                    <th className="px-2 py-1.5 font-normal">Name</th>
                    <th className="px-2 py-1.5 font-normal">Id</th>
                    <th className="px-2 py-1.5 font-normal">Route</th>
                    <th className="px-2 py-1.5 font-normal">Steps</th>
                  </tr>
                </thead>
                <tbody>
                  {features.map((f) => (
                    <tr
                      key={f.id}
                      data-testid={`feature-map-row-${f.id}`}
                      className="border-b border-gray-800 last:border-b-0"
                    >
                      <td className="px-2 py-1.5 text-gray-200">{f.name}</td>
                      <td className="px-2 py-1.5 font-mono text-gray-400">{f.id}</td>
                      <td className="px-2 py-1.5 font-mono text-gray-400">{f.route ?? ''}</td>
                      <td className="px-2 py-1.5 text-gray-400">{f.steps.length}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <textarea
            aria-label="Feature map YAML"
            data-testid="feature-map-content"
            value={content}
            onChange={(e) => {
              setContent(e.target.value);
            }}
            readOnly={saving}
            spellCheck={false}
            rows={16}
            className="w-full rounded-lg border border-gray-700 bg-gray-900 px-2 py-1.5 font-mono text-xs text-gray-100 focus:border-gray-600 focus:outline-none"
          />
          {saveError && <ErrorLine testId="feature-map-save-error" error={saveError} />}
          <div className="flex items-center gap-3">
            <button
              type="button"
              data-testid="feature-map-save"
              onClick={() => void save()}
              disabled={saving}
              className="inline-flex items-center gap-1 rounded-md bg-blue-600 px-2.5 py-1 text-xs text-white hover:bg-blue-500 disabled:opacity-60"
            >
              {saving ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />}
              Save
            </button>
            {savedContent !== null && savedContent === content && (
              <span
                className="inline-flex items-center gap-1 text-xs text-emerald-400"
                data-testid="feature-map-saved"
              >
                <CheckCircle2 size={12} /> Saved
              </span>
            )}
          </div>
          <p className="text-xs text-gray-500">
            Saving writes the file in the project checkout. Someone still needs to commit it for it
            to ship with the repo.
          </p>
        </>
      )}
    </div>
  );
}
