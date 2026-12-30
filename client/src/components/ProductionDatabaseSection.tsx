import {
  PRODUCTION_DATABASE_REFRESH_MS,
  productionDatabaseSourceFrom,
  useProductionDatabase,
} from '@shared/hooks/useProductionDatabase';
import {
  PRODUCTION_DATABASE_COPY as COPY,
  databaseCopyText,
  databaseRestoreText,
} from '@shared/utils/productionDatabase';
import { useVisibleIntervalRefresh } from '../hooks/useVisibleIntervalRefresh';
import { api } from '../utils/api';

const source = productionDatabaseSourceFrom(api);
const confirm = async (question: string) => window.confirm(question);

const BUTTON =
  'rounded-lg px-3 py-1.5 text-xs text-white transition-colors disabled:cursor-not-allowed disabled:opacity-50';
const GRAY = `${BUTTON} bg-gray-700 hover:bg-gray-600`;

/**
 * The database of the production app of a project created with the self-running
 * option. Renders nothing for any other project.
 */
export default function ProductionDatabaseSection({
  project,
}: {
  project: { id: string; autonomy?: unknown };
}) {
  const s = useProductionDatabase(source, project, confirm);
  useVisibleIntervalRefresh(s.reload, PRODUCTION_DATABASE_REFRESH_MS, {
    enabled: !!project.autonomy,
  });
  if (!project.autonomy) return null;
  if (!s.data) {
    return s.failed ? (
      <p className="text-xs text-red-400" role="alert">
        {COPY.loadFailed}{' '}
        <button type="button" className="underline" onClick={() => void s.reload()}>
          Try again
        </button>
      </p>
    ) : (
      <p className="text-xs text-gray-500">Loading…</p>
    );
  }
  const { state, canManage, databases, restores } = s.data;
  const ready = state === 'ready';
  return (
    <div className="space-y-4" data-testid="production-database">
      {ready && !canManage && (
        <p className="text-xs text-amber-400" data-testid="database-read-only">
          {COPY.readOnly}
        </p>
      )}
      {s.problem && (
        <p className="text-xs text-red-400" role="alert" data-testid="database-problem">
          {s.problem}
        </p>
      )}
      <dl className="divide-y divide-gray-800">
        {s.fields.map((f) => (
          <div key={f.key} className="flex flex-wrap gap-2 py-2" data-testid={`database-${f.key}`}>
            <dt className="w-36 text-sm text-gray-400">{f.label}</dt>
            <dd
              className={`min-w-0 flex-1 basis-64 break-words text-sm ${f.bad ? 'text-red-400' : 'text-gray-200'}`}
            >
              {f.text}
              {f.key === 'password' && (
                <button
                  type="button"
                  className={`${GRAY} ml-3`}
                  disabled={!s.canChangePassword}
                  onClick={() => void s.changePassword()}
                  data-testid="database-change-password"
                >
                  {COPY.changePassword}
                </button>
              )}
            </dd>
          </div>
        ))}
      </dl>
      {ready && (
        <section className="space-y-2">
          <h4 className="text-sm font-medium text-gray-200">{COPY.restoreTitle}</h4>
          <p className="text-xs text-gray-500">{COPY.restoreHint}</p>
          <label className="block text-xs text-gray-400" htmlFor="database-restore-time">
            {COPY.restoreLabel}
          </label>
          <div className="flex flex-wrap gap-2">
            <input
              id="database-restore-time"
              className="rounded-lg border border-gray-700 bg-gray-900 px-3 py-1.5 text-sm text-gray-200 disabled:opacity-50"
              value={s.time}
              disabled={s.locked}
              onChange={(e) => s.setTime(e.target.value)}
              data-testid="database-restore-time"
            />
            <button
              type="button"
              className={`${BUTTON} bg-blue-600 hover:bg-blue-500`}
              disabled={!s.canRestore}
              onClick={() => void s.restore()}
              data-testid="database-restore"
            >
              {COPY.restoreButton}
            </button>
          </div>
          <ul className="space-y-1">
            {restores.map((r) => (
              <li
                key={r.id}
                className={`break-words text-xs ${r.state === 'failed' ? 'text-red-400' : 'text-gray-400'}`}
                data-testid={`database-restore-${r.id}`}
              >
                {databaseRestoreText(r)}
              </li>
            ))}
          </ul>
        </section>
      )}
      {databases.length > 1 && (
        <section className="space-y-2">
          <h4 className="text-sm font-medium text-gray-200">{COPY.databasesTitle}</h4>
          <ul className="divide-y divide-gray-800">
            {databases.map((d) => (
              <li
                key={d.id}
                className="flex flex-wrap items-center justify-between gap-2 py-2"
                data-testid={`database-copy-${d.id}`}
              >
                <span className="text-sm text-gray-200">{databaseCopyText(d)}</span>
                {!d.active && (
                  <span className="flex gap-2">
                    <button
                      type="button"
                      className={GRAY}
                      disabled={s.locked}
                      onClick={() => void s.use(d.id)}
                      data-testid={`database-use-${d.id}`}
                    >
                      {COPY.use}
                    </button>
                    <button
                      type="button"
                      className={`${BUTTON} bg-red-700 hover:bg-red-600`}
                      disabled={s.locked}
                      onClick={() => void s.remove(d.id)}
                      data-testid={`database-delete-${d.id}`}
                    >
                      {COPY.remove}
                    </button>
                  </span>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
