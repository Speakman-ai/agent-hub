import { useEffect, useRef, useState } from 'react';
import {
  formatTokens,
  parseReleaseSweepSettingsForm,
  releaseSweepTargetRows,
  type QaReleaseSweepSettingsWire,
  type QaReleaseSweepTargetWire,
} from '@shared/utils/qaReleaseSweep';
import { api } from '../utils/api';

const inputClass =
  'w-full rounded-md border border-gray-700 bg-gray-950 px-2 py-1.5 text-sm text-gray-100 focus:border-blue-500 focus:outline-none';

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

interface Form {
  autoFix: boolean;
  featureCap: string;
  tokenBudget: string;
  targets: QaReleaseSweepTargetWire[];
}

function toForm(settings: QaReleaseSweepSettingsWire): Form {
  return {
    autoFix: settings.autoFix,
    featureCap: String(settings.featureCap),
    tokenBudget: formatTokens(settings.tokenBudget),
    targets: releaseSweepTargetRows(settings),
  };
}

/**
 * Release sweep settings: which deploy environments get a sweep after each
 * successful deploy and the URL it walks, the per-run feature cap and token
 * budget, and whether findings start fix sessions.
 */
export default function QaReleaseSweepSettings({ projectId }: { projectId: string }) {
  // The form is tagged with the project it was loaded for. Until that
  // project's settings load, there is no form, so nothing can be saved to a
  // project from another project's values.
  const [loaded, setLoaded] = useState<{ projectId: string; form: Form } | null>(null);
  const form = loaded?.projectId === projectId ? loaded.form : null;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [newEnv, setNewEnv] = useState('');
  const currentProject = useRef(projectId);
  currentProject.current = projectId;

  useEffect(() => {
    let cancelled = false;
    setLoaded(null);
    setSaving(false);
    setError(null);
    setNotice(null);
    setNewEnv('');
    api
      .getQaReleaseSweepSettings(projectId)
      .then(({ settings }) => !cancelled && setLoaded({ projectId, form: toForm(settings) }))
      .catch((e) => !cancelled && setError(errorText(e)));
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const setForm = (update: Form | ((f: Form) => Form)) =>
    setLoaded((cur) =>
      cur && cur.projectId === projectId
        ? { projectId, form: typeof update === 'function' ? update(cur.form) : update }
        : cur,
    );

  const setTarget = (i: number, patch: Partial<QaReleaseSweepTargetWire>) =>
    setForm((f) => ({
      ...f,
      targets: f.targets.map((t, j) => (j === i ? { ...t, ...patch } : t)),
    }));

  const save = async () => {
    if (!form || saving) return;
    const parsed = parseReleaseSweepSettingsForm(form);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    const target = projectId;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const { settings } = await api.updateQaReleaseSweepSettings(target, parsed.input);
      if (currentProject.current !== target) return;
      setLoaded({ projectId: target, form: toForm(settings) });
      setNotice('Saved.');
    } catch (e) {
      if (currentProject.current === target) setError(errorText(e));
    } finally {
      if (currentProject.current === target) setSaving(false);
    }
  };

  const runNow = async (environment: string) => {
    const target = projectId;
    setError(null);
    setNotice(null);
    try {
      const { sweep } = await api.startQaReleaseSweep(target, environment);
      if (currentProject.current !== target) return;
      setNotice(
        sweep.error
          ? `The sweep of ${environment} could not run: ${sweep.error}`
          : `Started a sweep of ${environment}. Results appear on the QA page.`,
      );
    } catch (e) {
      if (currentProject.current === target) setError(errorText(e));
    }
  };

  const addEnv = () => {
    const name = newEnv.trim();
    if (!name || !form || form.targets.some((t) => t.environment === name)) return;
    setForm((f) => ({
      ...f,
      targets: [...f.targets, { environment: name, enabled: false, targetUrl: '' }],
    }));
    setNewEnv('');
  };

  return (
    <section
      className="flex flex-col gap-3 rounded-lg border border-gray-800 bg-gray-900/40 p-3"
      data-testid="qa-release-sweep-settings"
    >
      <div>
        <h2 className="text-sm font-medium text-gray-200">Release sweep</h2>
        <p className="mt-1 text-xs text-gray-500">
          After each successful deploy to a turned-on environment, the QA agent uses the deployed
          app the way a user would: it walks every feature in the feature map, checks its proof,
          saves a screenshot per feature, and files a QA finding card for each failure. No plan
          approval is needed.
        </p>
      </div>
      {!form ? (
        <div className="text-xs text-gray-500">Loading…</div>
      ) : (
        <>
          {form.targets.length === 0 ? (
            <div className="text-xs text-gray-500">
              No deploy environments yet. Add one by name to turn the sweep on for it.
            </div>
          ) : (
            <ul className="flex flex-col gap-2">
              {form.targets.map((t, i) => (
                <li
                  key={t.environment}
                  data-testid={`qa-sweep-target-${t.environment}`}
                  className="flex flex-col gap-1 md:flex-row md:items-center md:gap-2"
                >
                  <label className="inline-flex w-40 shrink-0 items-center gap-2 text-sm text-gray-200">
                    <input
                      type="checkbox"
                      aria-label={`Sweep after deploys to ${t.environment}`}
                      checked={t.enabled}
                      onChange={(e) => setTarget(i, { enabled: e.target.checked })}
                    />
                    {t.environment}
                  </label>
                  <input
                    className={inputClass}
                    aria-label={`Target URL for ${t.environment}`}
                    placeholder="https://staging.example.com"
                    value={t.targetUrl}
                    onChange={(e) => setTarget(i, { targetUrl: e.target.value })}
                  />
                  <button
                    type="button"
                    disabled={!t.enabled || !t.targetUrl.trim()}
                    onClick={() => void runNow(t.environment)}
                    title="Saved settings are used; save first if you changed this row."
                    className="shrink-0 rounded-md border border-gray-700 px-2.5 py-1 text-xs text-gray-300 hover:bg-gray-800 disabled:opacity-50"
                  >
                    Run now
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="flex items-center gap-2">
            <input
              className={`${inputClass} w-48`}
              aria-label="New environment name"
              placeholder="Environment name"
              value={newEnv}
              onChange={(e) => setNewEnv(e.target.value)}
            />
            <button
              type="button"
              onClick={addEnv}
              className="rounded-md border border-gray-700 px-2.5 py-1 text-xs text-gray-300 hover:bg-gray-800"
            >
              Add environment
            </button>
          </div>
          <div className="flex flex-wrap gap-3">
            <label className="flex flex-col gap-1 text-xs text-gray-400">
              Feature cap per run
              <input
                className={`${inputClass} w-32`}
                inputMode="numeric"
                aria-label="Feature cap per run"
                value={form.featureCap}
                onChange={(e) => setForm({ ...form, featureCap: e.target.value })}
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-gray-400">
              Token budget per run
              <input
                className={`${inputClass} w-40`}
                inputMode="numeric"
                aria-label="Token budget per run"
                value={form.tokenBudget}
                onChange={(e) => setForm({ ...form, tokenBudget: e.target.value })}
              />
            </label>
          </div>
          <label className="inline-flex items-start gap-2 text-sm text-gray-200">
            <input
              type="checkbox"
              className="mt-1"
              aria-label="Auto-fix sweep findings"
              checked={form.autoFix}
              onChange={(e) => setForm({ ...form, autoFix: e.target.checked })}
            />
            <span>
              Auto-fix findings
              <span className="block text-xs text-gray-500">
                Off by default. When on, each new finding card is assigned to the dev agent, which
                opens a fix session. Fixes ship through Finalize like any other change; the sweep
                never merges anything.
              </span>
            </span>
          </label>
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="qa-release-sweep-save"
              disabled={saving}
              onClick={() => void save()}
              className="rounded-md bg-blue-600 px-3 py-1.5 text-xs text-white hover:bg-blue-500 disabled:opacity-50"
            >
              {saving ? 'Saving…' : 'Save'}
            </button>
            {notice && <span className="text-xs text-gray-400">{notice}</span>}
          </div>
        </>
      )}
      {error && <div className="text-sm text-red-400">{error}</div>}
    </section>
  );
}
