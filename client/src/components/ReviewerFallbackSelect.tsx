import { useEffect, useMemo, useState } from 'react';
import { Loader2, Save } from 'lucide-react';

export interface ReviewFallback {
  engine: string;
  model: string;
}

interface Props {
  /** The reviewer agent's saved fallback, if any. */
  value: ReviewFallback | null | undefined;
  modelConfig: { engineValidModels?: Record<string, string[]> } | null;
  /** Save a fallback, or null to remove it. */
  onSave: (next: ReviewFallback | null) => Promise<void>;
  disabled?: boolean;
}

/**
 * The model a review switches to when the reviewer's own model keeps failing
 * on a passing provider error (at capacity, overloaded, rate limited). Shared
 * for the project's reviewer; with none set a review never switches model.
 */
export default function ReviewerFallbackSelect({
  value,
  modelConfig,
  onSave,
  disabled = false,
}: Props) {
  const [engine, setEngine] = useState(value?.engine ?? '');
  const [model, setModel] = useState(value?.model ?? '');
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    setEngine(value?.engine ?? '');
    setModel(value?.model ?? '');
    setStatus(null);
  }, [value?.engine, value?.model]);

  const engines = useMemo(
    () =>
      Object.keys(modelConfig?.engineValidModels ?? {}).filter(
        (e) => (modelConfig?.engineValidModels?.[e]?.length ?? 0) > 0,
      ),
    [modelConfig],
  );
  const models = engine ? (modelConfig?.engineValidModels?.[engine] ?? []) : [];
  const dirty = engine !== (value?.engine ?? '') || model !== (value?.model ?? '');
  const valid = engine === '' || (engine !== '' && model !== '');

  const save = async () => {
    setSaving(true);
    setStatus(null);
    try {
      await onSave(engine ? { engine, model } : null);
      setStatus('saved');
    } catch (err) {
      setStatus(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  const selectClass =
    'w-full bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 text-sm text-gray-100 focus:outline-none focus:border-gray-600 disabled:opacity-60';

  return (
    <div className="mt-4 border-t border-gray-700 pt-3" data-testid="reviewer-fallback">
      <div className="text-xs text-gray-300 mb-1">Fallback when the model is unavailable</div>
      <p className="text-[11px] text-gray-500 mb-2">
        If the reviewer&apos;s model keeps failing because it is at capacity, overloaded or rate
        limited, the review retries with this model and says so in the review. With none set, the
        review only retries its own model.
      </p>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <select
          aria-label="Fallback engine"
          data-testid="reviewer-fallback-engine"
          value={engine}
          disabled={disabled || saving || !modelConfig}
          onChange={(e) => {
            setEngine(e.target.value);
            setModel('');
          }}
          className={selectClass}
        >
          <option value="">None</option>
          {engines.map((e) => (
            <option key={e} value={e}>
              {e}
            </option>
          ))}
        </select>
        <select
          aria-label="Fallback model"
          data-testid="reviewer-fallback-model"
          value={model}
          disabled={disabled || saving || !engine}
          onChange={(e) => setModel(e.target.value)}
          className={selectClass}
        >
          <option value="">{engine ? 'Pick a model' : 'No fallback'}</option>
          {models.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </select>
      </div>
      <div className="flex items-center gap-2 mt-2">
        <button
          type="button"
          onClick={save}
          disabled={disabled || saving || !dirty || !valid}
          data-testid="reviewer-fallback-save"
          className="text-xs bg-emerald-800/50 text-emerald-400 hover:bg-emerald-800 px-2.5 py-1 rounded-md transition-colors disabled:opacity-50 flex items-center gap-1"
        >
          {saving ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />}
          Save fallback
        </button>
        {status === 'saved' && <span className="text-xs text-emerald-400">Saved</span>}
        {status && status !== 'saved' && <span className="text-xs text-red-400">{status}</span>}
      </div>
    </div>
  );
}
