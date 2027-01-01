import { AUTONOMY_REFRESH_MS } from '@shared/hooks/useProjectAutonomy';
import { useProductOwner } from '@shared/hooks/useProductOwner';
import {
  PRODUCT_OWNER_COPY,
  PRODUCT_OWNER_LIMITS,
  PRODUCT_OWNER_SETTING_KEYS,
  PRODUCT_RUN_LABELS,
  epicReviewText,
  leftOutText,
  productCaseParts,
  type ProductRunWire,
} from '@shared/utils/productOwner';
import { useVisibleIntervalRefresh } from '../hooks/useVisibleIntervalRefresh';
import { api } from '../utils/api';

const source = { get: api.getProductOwner, update: api.updateProject };

function Run({ run }: { run: ProductRunWire }) {
  const title = run.epicName ?? PRODUCT_RUN_LABELS[run.state];
  return (
    <details
      className="rounded-lg border border-gray-700 bg-gray-900/40 p-3 text-xs text-gray-300"
      data-testid="product-run"
    >
      <summary className="cursor-pointer text-sm text-gray-200">
        {title}
        <span className="block text-xs text-gray-500">
          {run.createdAt.slice(0, 10)}
          {run.epicName ? `, ${PRODUCT_RUN_LABELS[run.state].toLowerCase()}` : ''}
        </span>
      </summary>
      <dl className="mt-2 space-y-2">
        {run.reason && <dd className="whitespace-pre-line">{run.reason}</dd>}
        {run.leftOut.length > 0 && (
          <div>
            <dt className="text-gray-500">{PRODUCT_OWNER_COPY.leftOut}</dt>
            <dd className="whitespace-pre-line break-words">{leftOutText(run.leftOut)}</dd>
          </div>
        )}
        {run.case &&
          productCaseParts(run.case).map(({ label, text }) => (
            <div key={label}>
              <dt className="text-gray-500">{label}</dt>
              <dd className="whitespace-pre-line break-words">{text}</dd>
            </div>
          ))}
        {run.result && <dd data-testid="product-run-result">{epicReviewText(run.result)}</dd>}
      </dl>
    </details>
  );
}

/**
 * What the product owner of a self-running project planned and why, and what bounds it.
 * Renders nothing for any other project.
 */
export default function ProductOwnerSection({
  project,
  revision,
  onProjectsChange,
}: {
  project: { id: string; autonomy?: unknown };
  /** The project list. A new one means something changed on the server. */
  revision?: unknown;
  onProjectsChange?: () => void;
}) {
  const s = useProductOwner(source, project, revision, onProjectsChange);
  useVisibleIntervalRefresh(s.reload, AUTONOMY_REFRESH_MS, { enabled: !!project.autonomy });
  if (!project.autonomy) return null;
  const { state } = s;

  return (
    <div className="mt-6 space-y-3" data-testid="product-owner-section">
      <div>
        <span className="text-sm text-gray-200">{PRODUCT_OWNER_COPY.title}</span>
        <p className="text-xs text-gray-500">{PRODUCT_OWNER_COPY.hint}</p>
      </div>
      {!state && (
        <p className="text-xs text-gray-500">
          {s.failed ? 'This could not be loaded. It is tried again every minute.' : 'Loading…'}
        </p>
      )}
      {state && (
        <>
          {state.hold && (
            <p className="text-xs text-gray-400" data-testid="product-owner-hold">
              {state.hold.text}
            </p>
          )}
          {state.runs.length === 0 && (
            <p className="text-xs text-gray-500">{PRODUCT_OWNER_COPY.none}</p>
          )}
          {state.runs.map((run) => (
            <Run key={run.id} run={run} />
          ))}
          <div className="grid gap-3 sm:grid-cols-2">
            {PRODUCT_OWNER_SETTING_KEYS.map((key) => (
              <label key={key} className="text-xs text-gray-400">
                {PRODUCT_OWNER_LIMITS[key].label}
                <input
                  value={s.textOf(key)}
                  onChange={(e) => s.setText(key, e.target.value)}
                  inputMode="numeric"
                  disabled={s.locked}
                  className="mt-1 block w-24 rounded-lg border border-gray-700 bg-gray-900 px-2 py-1.5 text-sm text-gray-200 disabled:opacity-50"
                  data-testid={`product-owner-${key}`}
                />
                <span className="text-gray-500">{PRODUCT_OWNER_LIMITS[key].hint}</span>
              </label>
            ))}
          </div>
          {(s.error || s.problem) && (
            <p className="text-xs text-red-400" role="alert" data-testid="product-owner-problem">
              {s.error ?? `Not saved: ${s.problem}`}
            </p>
          )}
          <button
            type="button"
            className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs text-white transition-colors hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-50"
            disabled={s.locked || !s.changed || !!s.error}
            onClick={() => void s.saveSettings()}
            data-testid="product-owner-save"
          >
            {PRODUCT_OWNER_COPY.save}
          </button>
        </>
      )}
    </div>
  );
}
