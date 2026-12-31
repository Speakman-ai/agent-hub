import {
  GOALS_REFRESH_MS,
  goalsSourceFrom,
  useProjectGoals,
  type GoalsSession,
} from '@shared/hooks/useProjectGoals';
import {
  ENTERED_NUMBER_SOURCE,
  GOALS_COPY,
  GOAL_MEASURE_NAME_MAX,
  GOAL_MEASURE_UNIT_MAX,
  GOAL_TEXT_FIELDS,
  GOAL_TEXT_MAX,
  measureReadText,
  measureSourceText,
  measureValueText,
} from '@shared/utils/projectGoals';
import { useVisibleIntervalRefresh } from '../hooks/useVisibleIntervalRefresh';
import { api } from '../utils/api';

const source = goalsSourceFrom(api);

const BUTTON =
  'rounded-lg px-3 py-1.5 text-xs text-white transition-colors disabled:cursor-not-allowed disabled:opacity-50';
const PRIMARY = `${BUTTON} bg-blue-600 hover:bg-blue-500`;
const SECONDARY = `${BUTTON} bg-gray-700 hover:bg-gray-600`;
const FIELD =
  'w-full rounded-lg border border-gray-700 bg-gray-900 px-3 py-2 text-sm text-gray-200 focus:border-blue-500 focus:outline-none';

type State = ReturnType<typeof useProjectGoals>;

function GoalsForm({ s }: { s: State }) {
  const { draft, data } = s;
  if (!draft || !data) return null;
  return (
    <form
      className="space-y-4"
      data-testid="goals-form"
      onSubmit={(e) => {
        e.preventDefault();
        void s.saveEdit();
      }}
    >
      {draft.goals ? (
        <>
          {GOAL_TEXT_FIELDS.map(({ key, label, hint, required }) => (
            <label key={key} className="block space-y-1">
              <span className="text-sm text-gray-200">{label}</span>
              <span className="block text-xs text-gray-500">{hint}</span>
              <textarea
                className={FIELD}
                rows={key === 'must' ? 6 : 3}
                required={required}
                maxLength={GOAL_TEXT_MAX}
                value={draft.goals![key]}
                onChange={(e) => s.setText(key, e.target.value)}
                data-testid={`goals-input-${key}`}
              />
            </label>
          ))}
          <fieldset className="space-y-3">
            <legend className="text-sm text-gray-200">{GOALS_COPY.measures}</legend>
            {draft.goals.measures.map((m, i) => (
              <div
                key={i}
                className="flex flex-wrap items-end gap-2"
                data-testid={`goals-measure-input-${i}`}
              >
                <label className="min-w-0 flex-1 basis-40 space-y-1">
                  <span className="text-xs text-gray-500">{GOALS_COPY.measureName}</span>
                  <input
                    className={FIELD}
                    required
                    maxLength={GOAL_MEASURE_NAME_MAX}
                    value={m.name}
                    onChange={(e) => s.setMeasure(i, { name: e.target.value })}
                  />
                </label>
                <label className="min-w-0 flex-1 basis-40 space-y-1">
                  <span className="text-xs text-gray-500">{GOALS_COPY.measureSource}</span>
                  <select
                    className={FIELD}
                    value={m.source}
                    onChange={(e) => s.setMeasure(i, { source: e.target.value })}
                  >
                    {!data.sources.some((known) => known.key === m.source) && (
                      <option value={m.source}>{m.source}</option>
                    )}
                    {data.sources.map((known) => (
                      <option key={known.key} value={known.key} title={known.description}>
                        {known.label}
                      </option>
                    ))}
                  </select>
                </label>
                {m.source === ENTERED_NUMBER_SOURCE && (
                  <label className="min-w-0 flex-1 basis-32 space-y-1">
                    <span className="text-xs text-gray-500">{GOALS_COPY.measureUnit}</span>
                    <input
                      className={FIELD}
                      maxLength={GOAL_MEASURE_UNIT_MAX}
                      value={m.unit ?? ''}
                      onChange={(e) => s.setMeasure(i, { unit: e.target.value || null })}
                    />
                  </label>
                )}
                <button
                  type="button"
                  className={SECONDARY}
                  aria-label={`${GOALS_COPY.removeMeasure} ${m.name || `measure ${i + 1}`}`}
                  onClick={() => s.removeMeasure(i)}
                >
                  {GOALS_COPY.removeMeasure}
                </button>
              </div>
            ))}
            {s.canAddMeasure && (
              <button
                type="button"
                className={SECONDARY}
                onClick={s.addMeasure}
                data-testid="goals-add-measure"
              >
                {GOALS_COPY.addMeasure}
              </button>
            )}
          </fieldset>
        </>
      ) : (
        <textarea
          className={`${FIELD} font-mono`}
          rows={20}
          spellCheck={false}
          aria-label={GOALS_COPY.repair}
          value={draft.content ?? ''}
          onChange={(e) => s.setContent(e.target.value)}
          data-testid="goals-input-file"
        />
      )}
      <p className="text-xs text-gray-500">{GOALS_COPY.saveHint}</p>
      <div className="flex gap-2">
        <button type="submit" className={PRIMARY} disabled={s.busy} data-testid="goals-save">
          {GOALS_COPY.save}
        </button>
        <button type="button" className={SECONDARY} disabled={s.busy} onClick={s.cancelEdit}>
          {GOALS_COPY.cancel}
        </button>
      </div>
    </form>
  );
}

function Measures({ s }: { s: State }) {
  const { data } = s;
  if (!data) return null;
  return (
    <section className="space-y-2">
      <h4 className="text-sm font-medium text-gray-200">{GOALS_COPY.measures}</h4>
      {data.measures.length === 0 && (
        <p className="text-xs text-gray-500">{GOALS_COPY.noMeasures}</p>
      )}
      <ul className="divide-y divide-gray-800">
        {data.measures.map((m) => (
          <li key={m.id} className="space-y-1 py-3" data-testid={`goal-measure-${m.id}`}>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="text-sm text-gray-200">{m.name}</span>
              <span
                className={`text-sm font-medium ${m.value === null ? 'text-amber-400' : 'text-white'}`}
                data-testid={`goal-value-${m.id}`}
              >
                {measureValueText(m)}
              </span>
            </div>
            <p className="break-words text-xs text-gray-400">{measureSourceText(m)}</p>
            <p className="text-xs text-gray-500" data-testid={`goal-read-${m.id}`}>
              {measureReadText(m)}
            </p>
            {m.entered && data.canEdit && (
              <form
                className="flex flex-wrap items-center gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void s.enterNumber(m);
                }}
              >
                <input
                  className={`${FIELD} max-w-40`}
                  inputMode="decimal"
                  aria-label={`${GOALS_COPY.enterLabel}: ${m.name}`}
                  placeholder={GOALS_COPY.enterLabel}
                  value={s.numbers[m.id] ?? ''}
                  onChange={(e) => s.setNumber(m.id, e.target.value)}
                  data-testid={`goal-number-${m.id}`}
                />
                <button
                  type="submit"
                  className={SECONDARY}
                  disabled={s.busy}
                  data-testid={`goal-enter-${m.id}`}
                >
                  {GOALS_COPY.enter}
                </button>
                {s.notANumber === m.id && (
                  <p className="text-xs text-red-400" role="alert">
                    {GOALS_COPY.notANumber}
                  </p>
                )}
              </form>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * What a project created with the self-running option is for, and the numbers that show
 * whether a change helped. Renders nothing for any other project.
 */
export default function ProjectGoalsSection({
  project,
  revision,
  onSessionStarted,
}: {
  project: { id: string; autonomy?: unknown };
  /** The project list. A new one means something changed on the server. */
  revision?: unknown;
  onSessionStarted?: (session: GoalsSession) => void;
}) {
  const s = useProjectGoals(source, project, revision, onSessionStarted);
  useVisibleIntervalRefresh(s.reload, GOALS_REFRESH_MS, { enabled: !!project.autonomy });
  if (!project.autonomy) return null;
  const { data } = s;
  if (!data) {
    return s.failed ? (
      <p className="text-xs text-red-400" role="alert">
        {GOALS_COPY.loadFailed}{' '}
        <button type="button" className="underline" onClick={() => void s.reload()}>
          Try again
        </button>
      </p>
    ) : (
      <p className="text-xs text-gray-500">Loading…</p>
    );
  }
  const { document: file, pending } = data;
  return (
    <div className="space-y-4" data-testid="project-goals">
      <p className="text-xs text-gray-500">{GOALS_COPY.fileHint}</p>
      {!data.canEdit && (
        <p className="text-xs text-amber-400" data-testid="goals-read-only">
          {GOALS_COPY.readOnly}
        </p>
      )}
      {pending && (
        <p className="text-xs text-amber-400" data-testid="goals-pending">
          {pending.open ? GOALS_COPY.pendingOpen : GOALS_COPY.pendingShipping}{' '}
          <button type="button" className="underline" onClick={s.openPending}>
            {GOALS_COPY.openPending}
          </button>
        </p>
      )}
      {s.problem && (
        <p className="text-xs text-red-400" role="alert" data-testid="goals-problem">
          {s.problem}
        </p>
      )}
      {file?.parseError && (
        <p
          className="break-words text-xs text-red-400"
          role="alert"
          data-testid="goals-parse-error"
        >
          {GOALS_COPY.parseFailed} {file.parseError}
        </p>
      )}
      {!file && <p className="text-xs text-gray-400">{GOALS_COPY.noRepository}</p>}
      {file && !file.version && <p className="text-xs text-gray-400">{GOALS_COPY.missing}</p>}
      {s.draft ? (
        <GoalsForm s={s} />
      ) : (
        <>
          {file?.goals && (
            <dl className="space-y-3">
              {GOAL_TEXT_FIELDS.map(({ key, label }) => (
                <div key={key} data-testid={`goals-${key}`}>
                  <dt className="text-sm font-medium text-gray-200">{label}</dt>
                  <dd className="whitespace-pre-wrap break-words text-sm text-gray-400">
                    {file.goals![key] || GOALS_COPY.empty}
                  </dd>
                </div>
              ))}
            </dl>
          )}
          {s.canEdit && (
            <button
              type="button"
              className={PRIMARY}
              onClick={s.startEdit}
              data-testid="goals-edit"
            >
              {s.editLabel}
            </button>
          )}
        </>
      )}
      {file?.goals && <Measures s={s} />}
    </div>
  );
}
