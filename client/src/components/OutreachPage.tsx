import { useId, useState, type ReactNode } from 'react';
import { Mail } from 'lucide-react';
import { AUTONOMY_REFRESH_MS } from '@shared/hooks/useProjectAutonomy';
import { useOutreach, type OutreachView } from '@shared/hooks/useOutreach';
import {
  OUTREACH_COPY,
  OUTREACH_DECLINE_REASON_MAX,
  type OutreachDraftWire,
  type OutreachWire,
} from '@shared/utils/outreach';
import {
  ANSWERED_SHOWN,
  attentionLines,
  OUTREACH_VIEW_COPY as COPY,
  approveAllQuestion,
  approveAllResult,
  broughtText,
  copyText,
  dayOf,
  draftActions,
  draftDetail,
  draftGroups,
  draftStateLabel,
  formRows,
  hasAddedLines,
  hasOutreach,
  isAnswered,
  isSent,
  lapseText,
  limitOf,
  needsPerson,
  localDay,
  recipientsText,
  runText,
  shownText,
  targetLink,
  targetName,
  unaskedText,
  webLink,
  whatNow,
  withValue,
  type DraftGroup,
} from '@shared/utils/outreachView';
import { useVisibleIntervalRefresh } from '../hooks/useVisibleIntervalRefresh';
import { api } from '../utils/api';
import { copyToClipboard } from '../utils/export';

const FIELD =
  'mt-1 block w-full rounded-lg border border-gray-700 bg-gray-900 px-2 py-1.5 text-sm text-gray-200 disabled:opacity-60';
const BUTTON = {
  primary: 'bg-sky-600 text-white hover:bg-sky-500',
  plain: 'bg-gray-800 text-gray-200 hover:bg-gray-700',
} as const;

function Button({
  onClick,
  tone = 'plain',
  disabled = false,
  testId,
  children,
}: {
  onClick: () => void;
  tone?: keyof typeof BUTTON;
  disabled?: boolean;
  testId?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      data-testid={testId}
      className={`rounded-lg px-3 py-1.5 text-sm disabled:cursor-not-allowed disabled:opacity-50 ${BUTTON[tone]}`}
    >
      {children}
    </button>
  );
}

function Link({ href, testId, children }: { href: string; testId?: string; children: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      data-testid={testId}
      className="text-sky-400 [overflow-wrap:anywhere] hover:underline"
    >
      {children}
    </a>
  );
}

function Part({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-gray-500">{label}</dt>
      <dd className="text-sm text-gray-200 [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

function Problem({ children }: { children: ReactNode }) {
  return (
    <p className="text-sm text-red-400" role="alert" data-testid="outreach-problem">
      {children}
    </p>
  );
}

/** Everything that would leave the Hub, as it would leave. */
function Content({ draft, senderName }: { draft: OutreachDraftWire; senderName: string }) {
  const { kind, rules, target } = draft;
  const rulesUrl = webLink(rules?.url);
  const source = webLink(target.sourceUrl);
  return (
    <dl className="space-y-3">
      {rules && (
        <Part label={COPY.rules}>
          {rules.quotes.map((quote) => (
            <blockquote key={quote} className="border-l-2 border-gray-700 pl-2">
              {quote}
            </blockquote>
          ))}
          {rulesUrl && <Link href={rulesUrl}>{COPY.rulesPage}</Link>}
          {rules.found !== true && <p className="text-amber-400">{COPY.rulesUnchecked}</p>}
        </Part>
      )}
      {source && (
        <Part label={COPY.addressFrom}>
          <Link href={source}>{source}</Link>
        </Part>
      )}
      {draft.sendsFrom && kind !== 'announcement' && (
        <Part label={COPY.sendsFrom}>
          <span data-testid="outreach-from">{draft.sendsFrom}</span>
        </Part>
      )}
      {kind === 'announcement' && !isSent(draft) && (
        <Part label={COPY.recipients}>{recipientsText(draft)}</Part>
      )}
      {draft.subject && <Part label={COPY.subject}>{draft.subject}</Part>}
      {draft.form ? (
        <Part label={COPY.form}>
          <ul data-testid="outreach-form">
            {formRows(draft, senderName).map(({ label, value }, i) => (
              <li key={i}>
                <span className="text-gray-400">{label}:</span> {value}
              </li>
            ))}
          </ul>
        </Part>
      ) : (
        <Part label={hasAddedLines(draft) ? COPY.wholeMessage : COPY.text}>
          <p className="whitespace-pre-wrap" data-testid="outreach-text">
            {shownText(draft)}
          </p>
        </Part>
      )}
    </dl>
  );
}

function OpenForm({ draft, view }: { draft: OutreachDraftWire; view: OutreachView }) {
  const form = view.formOf(draft.id)!;
  const set = (next: object) => view.setForm(draft.id, { ...form, ...next });
  const submit = {
    edit: view.busy ? COPY.saving : COPY.save,
    decline: COPY.decline,
    sent: COPY.confirmSent,
  }[form.type];
  return (
    <form
      className="space-y-3"
      data-testid={`outreach-form-${form.type}`}
      onSubmit={(e) => {
        e.preventDefault();
        void view.submit(draft);
      }}
    >
      {form.type === 'edit' && (
        <>
          {(draft.kind === 'message' || draft.kind === 'announcement') && (
            <label className="block text-xs text-gray-400">
              {COPY.subject}
              <input
                className={FIELD}
                value={form.subject}
                disabled={view.busy}
                onChange={(e) => set({ subject: e.target.value })}
              />
            </label>
          )}
          {draft.form ? (
            <>
              {draft.form.fields.map((field, i) => (
                <label key={i} className="block text-xs text-gray-400">
                  {field.label}
                  <input
                    className={FIELD}
                    value={form.values[i] ?? ''}
                    disabled={view.busy}
                    onChange={(e) => set({ values: withValue(form.values, i, e.target.value) })}
                  />
                </label>
              ))}
              <p className="text-xs text-gray-500">{COPY.formHint}</p>
            </>
          ) : (
            <label className="block text-xs text-gray-400">
              {COPY.text}
              <textarea
                className={FIELD}
                rows={10}
                value={form.text}
                disabled={view.busy}
                onChange={(e) => set({ text: e.target.value })}
              />
            </label>
          )}
        </>
      )}
      {form.type === 'decline' && (
        <>
          <label className="block text-xs text-gray-400">
            {COPY.declineReason}
            <textarea
              className={FIELD}
              rows={2}
              maxLength={OUTREACH_DECLINE_REASON_MAX}
              value={form.reason}
              disabled={view.busy}
              onChange={(e) => set({ reason: e.target.value })}
            />
          </label>
          {draft.kind === 'message' && (
            <label className="flex items-center gap-2 text-sm text-gray-300">
              <input
                type="checkbox"
                checked={form.neverContact}
                disabled={view.busy}
                onChange={(e) => set({ neverContact: e.target.checked })}
              />
              {COPY.neverContact}
            </label>
          )}
        </>
      )}
      {form.type === 'sent' && (
        <div className="grid gap-3 sm:grid-cols-[10rem_1fr]">
          <label className="block text-xs text-gray-400">
            {COPY.sentDay}
            <input
              type="date"
              className={FIELD}
              max={localDay()}
              value={form.day}
              disabled={view.busy}
              onChange={(e) => set({ day: e.target.value })}
            />
          </label>
          <label className="block text-xs text-gray-400">
            {COPY.sentUrl}
            <input
              className={FIELD}
              inputMode="url"
              placeholder="https://"
              value={form.url}
              disabled={view.busy}
              onChange={(e) => set({ url: e.target.value })}
            />
          </label>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <button
          type="submit"
          disabled={view.busy}
          className={`rounded-lg px-3 py-1.5 text-sm disabled:opacity-50 ${BUTTON.primary}`}
        >
          {submit}
        </button>
        <Button onClick={() => view.setForm(draft.id, null)} disabled={view.busy}>
          {COPY.cancel}
        </Button>
      </div>
    </form>
  );
}

function CopyButton({ text, children }: { text: string; children: string }) {
  const [result, setResult] = useState<{ of: string; ok: boolean } | null>(null);
  // What is in the clipboard is not this text any more once it was edited.
  const shown = result?.of === text ? result : null;
  return (
    <>
      <Button
        onClick={() =>
          void copyToClipboard(text).then((ok: boolean) => setResult({ of: text, ok }))
        }
      >
        {shown?.ok ? COPY.copied : children}
      </Button>
      {shown?.ok === false && <Problem>{COPY.copyFailed}</Problem>}
    </>
  );
}

function Actions({
  draft,
  view,
  senderName,
}: {
  draft: OutreachDraftWire;
  view: OutreachView;
  senderName: string;
}) {
  const can = draftActions(draft);
  const link = targetLink(draft);
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="outreach-actions">
      {can.approve && (
        <Button tone="primary" onClick={() => void view.approve(draft)} disabled={view.busy}>
          {COPY.approve}
        </Button>
      )}
      {can.copy && <CopyButton text={copyText(draft, senderName)}>{COPY.copy}</CopyButton>}
      {can.copy && hasAddedLines(draft) && (
        <CopyButton text={draft.fullText}>{COPY.copyWhole}</CopyButton>
      )}
      {can.edit && (
        <Button onClick={() => view.startEdit(draft)} disabled={view.busy}>
          {COPY.edit}
        </Button>
      )}
      {can.markSent && (
        <Button onClick={() => view.startSent(draft)} disabled={view.busy}>
          {COPY.markSent}
        </Button>
      )}
      {can.decline && (
        <Button onClick={() => view.startDecline(draft)} disabled={view.busy}>
          {COPY.decline}
        </Button>
      )}
      {link && (
        <span className="text-sm">
          <Link href={link.href} testId="outreach-target">
            {link.label}
          </Link>
        </span>
      )}
    </div>
  );
}

function Draft({
  draft,
  view,
  senderName,
}: {
  draft: OutreachDraftWire;
  view: OutreachView;
  senderName: string;
}) {
  const answered = isAnswered(draft);
  const [open, setOpen] = useState(false);
  const form = view.formOf(draft.id);
  const problem = view.problemOf(draft.id);
  const detail = draftDetail(draft);
  const { onApproval, result } = draft;
  const sentUrl = webLink(result.url);
  const waits = needsPerson(draft);
  const lapse = lapseText(draft);
  return (
    <article
      className="space-y-3 rounded-xl border border-gray-800 bg-gray-900/40 p-4"
      data-testid="outreach-draft"
      data-draft-id={draft.id}
    >
      <header className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h4 className="min-w-0 text-sm font-medium text-gray-100 [overflow-wrap:anywhere]">
          {targetName(draft)}
        </h4>
        <span
          className={`text-xs ${waits ? 'text-amber-400' : 'text-gray-400'}`}
          data-testid="outreach-state"
        >
          {draftStateLabel(draft)}
          {isSent(draft) && result.sentAt && `, ${dayOf(result.sentAt)}`}
        </span>
      </header>
      <dl>
        <Part label={COPY.reason}>{draft.reason}</Part>
      </dl>
      {lapse && (
        <p className="text-sm text-amber-400" data-testid="outreach-lapse">
          {lapse}
        </p>
      )}
      {detail && (
        <p
          className="whitespace-pre-wrap text-sm text-amber-400 [overflow-wrap:anywhere]"
          data-testid="outreach-detail"
        >
          {detail}
        </p>
      )}
      {isSent(draft) && (
        <div className="space-y-1 text-sm text-gray-300" data-testid="outreach-result">
          {result.text && <p className="[overflow-wrap:anywhere]">{result.text}</p>}
          {sentUrl && (
            <p>
              <Link href={sentUrl}>{COPY.sentLink}</Link>
            </p>
          )}
          {draft.withoutAsking && <p>{COPY.withoutAsking}</p>}
          {result.repliedAt && <p>They answered on {dayOf(result.repliedAt)}.</p>}
          <p>{broughtText(result)}</p>
        </div>
      )}
      {answered && !form && (
        <button
          type="button"
          className="text-sm text-sky-400 hover:underline"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? COPY.hide : COPY.show}
        </button>
      )}
      {form?.type !== 'edit' && (!answered || open || form) && (
        <Content draft={draft} senderName={senderName} />
      )}
      {(waits || (open && draft.state === 'declined')) && draft.canDecide && (
        <p className="text-sm text-gray-300" data-testid="outreach-on-approval">
          {whatNow(draft)}
        </p>
      )}
      {problem && problem !== detail && problem !== onApproval.text && <Problem>{problem}</Problem>}
      {form ? (
        <OpenForm draft={draft} view={view} />
      ) : (
        (!answered || open) && <Actions draft={draft} view={view} senderName={senderName} />
      )}
    </article>
  );
}

function Group({
  group,
  view,
  data,
}: {
  group: DraftGroup;
  view: OutreachView;
  data: OutreachWire;
}) {
  const [all, setAll] = useState(false);
  const { senderName } = data.settings;
  const answered = all ? group.answered : group.answered.slice(0, ANSWERED_SHOWN);
  const more = group.answered.length - answered.length;
  const { email, problem, seesReplies } = data.gmail;
  return (
    <section className="space-y-3" data-testid={`outreach-${group.kind}`}>
      <h3 className="text-base font-medium text-gray-200">{group.title}</h3>
      {group.kind === 'message' && (
        <p className="text-xs text-gray-500" data-testid="outreach-gmail">
          {email ? `${COPY.gmail} ${email}. ` : ''}
          {problem ?? (seesReplies ? '' : OUTREACH_COPY.seesNoReplies)}
        </p>
      )}
      {group.open.length + group.answered.length === 0 && (
        <p className="text-sm text-gray-500">{COPY.kindEmpty}</p>
      )}
      {[...group.open, ...answered].map((draft) => (
        <Draft key={draft.id} draft={draft} view={view} senderName={senderName} />
      ))}
      {more > 0 && <Button onClick={() => setAll(true)}>Show {more} more</Button>}
    </section>
  );
}

function ApproveAll({ view }: { view: OutreachView }) {
  const { asked, outcome, approvable } = view;
  return (
    <div className="space-y-2" data-testid="outreach-approve-all">
      {!asked && approvable.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            tone="primary"
            onClick={view.startApproveAll}
            disabled={view.busy || view.editing}
            testId="outreach-approve-all-start"
          >
            {COPY.approveAll} ({approvable.length})
          </Button>
          {view.editing && <span className="text-xs text-gray-400">{COPY.approveAllEditing}</span>}
        </div>
      )}
      {asked && (
        <div
          role="group"
          aria-label={COPY.approveAll}
          className="space-y-3 rounded-xl border border-amber-700 bg-amber-950/30 p-4"
        >
          <p className="text-sm text-gray-100" data-testid="outreach-approve-all-question">
            {approveAllQuestion(asked)}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              tone="primary"
              onClick={() => void view.approveAll()}
              disabled={view.busy || view.editing}
              testId="outreach-approve-all-yes"
            >
              {COPY.approveAllYes}
            </Button>
            <Button onClick={view.cancelApproveAll} disabled={view.busy}>
              {COPY.cancel}
            </Button>
          </div>
        </div>
      )}
      {outcome && (
        <div role="status" className="text-sm text-gray-200" data-testid="outreach-outcome">
          <p>{approveAllResult(outcome)}</p>
          <ul className="text-amber-400">
            {outcome.failed.map(({ id, name, why }) => (
              <li key={id}>
                {name}: {why}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function Settings({ view, data }: { view: OutreachView; data: OutreachWire }) {
  const ids = useId();
  const { settings: form } = view;
  if (!form || (!data.canChange && !data.canSendWithoutAsking)) return null;
  return (
    <section
      className="space-y-4 rounded-xl border border-gray-800 bg-gray-900/40 p-4"
      data-testid="outreach-settings"
    >
      <h3 className="text-base font-medium text-gray-200">{COPY.settings}</h3>
      <label className="block text-xs text-gray-400">
        {OUTREACH_COPY.everyDays}
        <input
          className={`${FIELD} max-w-24`}
          inputMode="numeric"
          value={form.everyDays}
          disabled={view.busy}
          onChange={(e) => view.setSettings({ everyDays: e.target.value })}
        />
        <span className="text-gray-500">{OUTREACH_COPY.everyDaysHint}</span>
      </label>
      {data.canSendWithoutAsking && (
        <div className="space-y-4" data-testid="outreach-owner-settings">
          <p className="text-xs text-gray-500">{COPY.settingsOwner}</p>
          <div className="grid gap-3 sm:grid-cols-2">
            {(['senderName', 'senderAddress'] as const).map((key) => (
              <label key={key} className="block text-xs text-gray-400">
                {OUTREACH_COPY[key]}
                <input
                  className={FIELD}
                  value={form[key]}
                  disabled={view.busy}
                  onChange={(e) => view.setSettings({ [key]: e.target.value })}
                />
              </label>
            ))}
          </div>
          <p className="text-xs text-gray-500">{OUTREACH_COPY.senderHint}</p>
          {data.settings.kinds.map(({ kind, label, note, sentToday, lapsed }) => {
            const { on, limit } = form.kinds[kind];
            const name = `${ids}-${kind}`;
            return (
              <div
                key={kind}
                className="space-y-2 border-t border-gray-800 pt-3"
                data-testid={`outreach-kind-${kind}`}
              >
                <label className="flex items-center gap-2 text-sm text-gray-200">
                  <input
                    type="checkbox"
                    role="switch"
                    checked={on}
                    disabled={view.busy}
                    aria-describedby={name}
                    onChange={(e) => view.setKind(kind, { on: e.target.checked })}
                  />
                  {label}: {OUTREACH_COPY.sendWithoutAsking}
                </label>
                <div id={name} className="space-y-1 text-xs">
                  <p className={on ? 'text-amber-400' : 'text-gray-300'}>
                    {unaskedText(kind, limitOf(kind, limit), data.gmail.email)}
                  </p>
                  <p className="text-gray-500">{note}</p>
                </div>
                {lapsed && <p className="text-xs text-amber-400">{lapsed}</p>}
                {view.waitsForApproval(kind) && (
                  <p className="text-xs text-amber-400">{COPY.waitsForApproval}</p>
                )}
                <label className="block text-xs text-gray-400">
                  {OUTREACH_COPY.dailyLimit}
                  <input
                    className={`${FIELD} max-w-24`}
                    inputMode="numeric"
                    value={limit}
                    disabled={view.busy}
                    onChange={(e) => view.setKind(kind, { limit: e.target.value })}
                  />
                  <span className="text-gray-500">Sent today: {sentToday}</span>
                </label>
              </div>
            );
          })}
        </div>
      )}
      {view.settingsProblem && <Problem>{view.settingsProblem}</Problem>}
      <Button
        tone="primary"
        onClick={() => void view.saveSettings()}
        disabled={view.busy || !view.settingsChanged}
        testId="outreach-settings-save"
      >
        {COPY.save}
      </Button>
    </section>
  );
}

/**
 * The drafts of a project's outreach agent: read, change, approve, or send yourself and say
 * so. Nothing for a project without the self-running option.
 */
export default function OutreachPage({
  project,
  revision,
}: {
  project: { id: string; name?: string; autonomy?: unknown };
  /** Another value whenever something may have changed on the server. */
  revision?: unknown;
}) {
  const view = useOutreach(api, project, revision);
  useVisibleIntervalRefresh(view.reload, AUTONOMY_REFRESH_MS, { enabled: hasOutreach(project) });
  if (!hasOutreach(project)) return null;
  const { data } = view;
  return (
    <div className="mx-auto max-w-3xl space-y-6" data-testid="outreach-page">
      <div>
        <div className="flex items-center gap-2">
          <Mail className="shrink-0 text-amber-400" size={20} />
          <h2 className="min-w-0 text-xl font-semibold text-gray-100">
            {project.name} · {OUTREACH_COPY.title}
          </h2>
        </div>
        <p className="mt-1 text-sm text-gray-400">{OUTREACH_COPY.hint}</p>
      </div>
      {view.failed && (
        <p className="text-sm text-red-400" role="alert" data-testid="outreach-failed">
          {COPY.failed}{' '}
          <button type="button" className="underline" onClick={() => void view.reload()}>
            {COPY.retry}
          </button>
        </p>
      )}
      {!data && !view.failed && <p className="text-sm text-gray-500">{COPY.loading}</p>}
      {data && (
        <>
          <div className="space-y-1">
            <div className="text-sm text-gray-200" data-testid="outreach-waiting">
              {attentionLines(data.counts).map((line) => (
                <p key={line}>{line}</p>
              ))}
            </div>
            <p className="text-xs text-gray-500" data-testid="outreach-run">
              {runText(data)}
            </p>
          </div>
          <ApproveAll view={view} />
          {data.drafts.length === 0 ? (
            <p className="text-sm text-gray-400">{COPY.none}</p>
          ) : (
            draftGroups(data.drafts).map((group) => (
              <Group key={group.kind} group={group} view={view} data={data} />
            ))
          )}
          <Settings view={view} data={data} />
        </>
      )}
    </div>
  );
}
