import { useId, useState, type ReactNode } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  ClipboardCheck,
  Loader2,
  Pencil,
  Plus,
  Trash2,
} from 'lucide-react';
import {
  EMPTY_CASE_FIELDS,
  acceptanceCaseDecisionText,
  acceptanceCaseFields,
  acceptanceCaseStaleText,
  acceptanceCaseStateLabel,
  caseFieldsComplete,
  withMovedCase,
  withSavedCase,
  withoutCase,
  type AcceptanceCaseFields,
  type AcceptanceCaseSource,
  type ReviewedCaseList,
} from '@shared/utils/acceptanceCaseReview';
import {
  ACCEPTANCE_CASE_LIMITS as LIMITS,
  type AcceptanceCase,
  type AcceptanceCaseState,
} from '@shared/utils/acceptanceCases';
import { QA_SCREEN_SIZES, qaScreenSizeLabel, qaScreenSizeOf } from '@shared/utils/qaScreenSize';
import { useAcceptanceCases } from '@shared/hooks/useAcceptanceCases';
import { api } from '../utils/api';
import { SESSION_UPDATED_WINDOW_EVENT } from '../utils/sessionUpdatedEvent';

const STATE_CLASS: Record<AcceptanceCaseState, string> = {
  none: 'bg-gray-700/40 text-gray-300',
  drafting: 'bg-sky-500/15 text-sky-300',
  draft: 'bg-amber-500/15 text-amber-300',
  approved: 'bg-emerald-500/15 text-emerald-300',
  stale: 'bg-orange-500/15 text-orange-300',
  not_needed: 'bg-gray-700/40 text-gray-300',
};
const FIELD_CLASS =
  'w-full rounded-lg border border-gray-700 bg-gray-800 px-2.5 py-1.5 text-sm text-gray-100 placeholder-gray-500 focus:border-gray-500 focus:outline-none';
const SECONDARY_BUTTON =
  'rounded-lg border border-gray-700 bg-gray-800/60 px-2.5 py-1 text-xs font-medium text-gray-200 hover:bg-gray-700 disabled:cursor-not-allowed disabled:opacity-50';
const PRIMARY_BUTTON =
  'rounded-lg bg-indigo-600 px-3 py-1 text-xs font-medium text-white hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-50';
const ICON_BUTTON =
  'rounded p-1 text-gray-500 hover:bg-gray-800 hover:text-gray-200 disabled:cursor-not-allowed disabled:opacity-30';

/** The case being written: `id` is null for a new one, `revision` the list it was started on. */
interface Editing {
  id: string | null;
  fields: AcceptanceCaseFields;
  revision: number;
}

function CaseForm({
  editing,
  busy,
  onChange,
  onSave,
  onCancel,
}: {
  editing: Editing;
  busy: boolean;
  onChange: (fields: AcceptanceCaseFields) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const id = useId();
  const { fields } = editing;
  const set = (patch: Partial<AcceptanceCaseFields>) => onChange({ ...fields, ...patch });
  const label = (name: string, text: string) => (
    <label htmlFor={`${id}-${name}`} className="mb-1 block text-xs text-gray-400">
      {text}
    </label>
  );
  return (
    <form
      data-testid="acceptance-case-form"
      className="space-y-2 rounded-lg border border-indigo-500/40 bg-gray-900/60 p-3"
      onSubmit={(e) => {
        e.preventDefault();
        onSave();
      }}
    >
      <div>
        {label('title', 'Title')}
        <input
          id={`${id}-title`}
          autoFocus
          value={fields.title}
          maxLength={LIMITS.title}
          onChange={(e) => set({ title: e.target.value })}
          className={FIELD_CLASS}
        />
      </div>
      <div>
        {label('steps', 'Steps')}
        <textarea
          id={`${id}-steps`}
          rows={3}
          value={fields.steps}
          maxLength={LIMITS.steps}
          onChange={(e) => set({ steps: e.target.value })}
          className={FIELD_CLASS}
        />
      </div>
      <div>
        {label('expected', 'Expected result')}
        <textarea
          id={`${id}-expected`}
          rows={2}
          value={fields.expected}
          maxLength={LIMITS.expected}
          onChange={(e) => set({ expected: e.target.value })}
          className={FIELD_CLASS}
        />
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        <div>
          {label('screen', 'Screen size')}
          <select
            id={`${id}-screen`}
            value={fields.screenSize}
            onChange={(e) => set({ screenSize: qaScreenSizeOf(e.target.value) })}
            className={FIELD_CLASS}
          >
            {QA_SCREEN_SIZES.map((size) => (
              <option key={size} value={size}>
                {qaScreenSizeLabel(size)}
              </option>
            ))}
          </select>
        </div>
        <div>
          {label('feature', 'Feature (optional)')}
          <input
            id={`${id}-feature`}
            value={fields.featureId ?? ''}
            maxLength={LIMITS.featureId}
            onChange={(e) => set({ featureId: e.target.value || null })}
            className={FIELD_CLASS}
          />
        </div>
      </div>
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onCancel} className={SECONDARY_BUTTON}>
          Cancel
        </button>
        <button
          type="submit"
          disabled={busy || !caseFieldsComplete(fields)}
          className={PRIMARY_BUTTON}
        >
          Save case
        </button>
      </div>
    </form>
  );
}

function CaseRow({ item, actions }: { item: AcceptanceCase; actions: ReactNode }) {
  return (
    <div
      data-testid="acceptance-case"
      className="rounded-lg border border-gray-800 bg-gray-900/40 px-3 py-2"
    >
      <div className="flex items-start gap-2">
        <span className="min-w-0 flex-1 break-words text-sm font-medium text-gray-100">
          {item.title}
        </span>
        {actions}
      </div>
      <dl className="mt-1 space-y-1 text-xs text-gray-300">
        <div>
          <dt className="text-gray-500">Steps</dt>
          <dd className="whitespace-pre-wrap break-words">{item.steps}</dd>
        </div>
        <div>
          <dt className="text-gray-500">Expected</dt>
          <dd className="whitespace-pre-wrap break-words">{item.expected}</dd>
        </div>
      </dl>
      <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-gray-500">
        <span>{qaScreenSizeLabel(item.screenSize)}</span>
        {item.featureId ? <span>Feature: {item.featureId}</span> : null}
        {item.covers ? <span className="break-words">Covers: {item.covers}</span> : null}
      </div>
    </div>
  );
}

function subscribeToCases(source: AcceptanceCaseSource, changed: () => void): () => void {
  const onBoard = (e: Event) => {
    if ('cardId' in source && (e as CustomEvent).detail?.projectId === source.projectId) changed();
  };
  const onSession = (e: Event) => {
    if ('sessionId' in source && (e as CustomEvent).detail?.session?.id === source.sessionId) {
      changed();
    }
  };
  window.addEventListener('kanban_update', onBoard);
  window.addEventListener(SESSION_UPDATED_WINDOW_EVENT, onSession);
  window.addEventListener('agenthub:ws_reconnected', changed);
  return () => {
    window.removeEventListener('kanban_update', onBoard);
    window.removeEventListener(SESSION_UPDATED_WINDOW_EVENT, onSession);
    window.removeEventListener('agenthub:ws_reconnected', changed);
  };
}

/** Open while the list needs a look: to approve it, or to see what the Hub approved. */
function opensByItself(list: ReviewedCaseList): boolean {
  return (
    (list.state === 'none' && !!list.draftError) ||
    list.state === 'draft' ||
    list.state === 'stale' ||
    (list.state === 'approved' && list.decision?.by === 'auto')
  );
}

const openKey = (sessionId: string) => `acceptance-cases-open:${sessionId}`;

/** What the person chose for this session, as long as the list is in the same state. */
function readOpenChoice(sessionId: string, state: AcceptanceCaseState): boolean | null {
  try {
    const stored = window.sessionStorage.getItem(openKey(sessionId));
    if (stored === `${state}:open`) return true;
    if (stored === `${state}:closed`) return false;
  } catch {
    /* storage unavailable */
  }
  return null;
}

/**
 * The acceptance cases of a card or a session, to read, edit and approve.
 * `chat` is pinned in a session's conversation, folds, and shows nothing while
 * there is neither a list nor a failed draft; `card` is a section of the card detail. Give it a `key` per
 * session or card.
 */
export default function AcceptanceCasesCard({
  source,
  variant,
  canEdit = true,
}: {
  source: AcceptanceCaseSource;
  variant: 'chat' | 'card';
  /** Without it the list is read-only. */
  canEdit?: boolean;
}) {
  const cases = useAcceptanceCases(source, { api, subscribe: subscribeToCases });
  const { list, busy, notice } = cases;
  const [editing, setEditing] = useState<Editing | null>(null);
  const [reason, setReason] = useState<string | null>(null);
  const [, rerender] = useState(0);
  const chat = variant === 'chat';
  const chatSessionId = chat && 'sessionId' in source ? source.sessionId : null;

  if (!list) {
    if (!cases.loadError) return null;
    return (
      <div className={chat ? 'mx-3 mb-2' : ''} data-testid="acceptance-cases-error">
        <p className="text-xs text-red-400">
          Acceptance cases: {cases.loadError}{' '}
          <button type="button" onClick={() => void cases.reload()} className="underline">
            Try again
          </button>
        </p>
      </div>
    );
  }
  if (chat && list.state === 'none' && !list.draftError) return null;

  const { state } = list;
  const open =
    !chatSessionId || (readOpenChoice(chatSessionId, state) ?? opensByItself(list)) || !!editing;
  const setOpen = (next: boolean) => {
    if (!chatSessionId) return;
    try {
      window.sessionStorage.setItem(openKey(chatSessionId), `${state}:${next ? 'open' : 'closed'}`);
    } catch {
      /* storage unavailable */
    }
    rerender((n) => n + 1);
  };

  const locked = busy || !!editing || reason !== null;
  const decision = acceptanceCaseDecisionText(list);
  const stale = acceptanceCaseStaleText(list);
  const nothingToTest = state === 'draft' && list.cases.length === 0;
  const canApprove = (state === 'draft' || state === 'stale') && list.cases.length > 0;

  async function saveCase() {
    if (!editing || !list) return;
    const result = await cases.save(
      withSavedCase(list.cases, editing.id, editing.fields),
      editing.revision,
    );
    // After a conflict the text stays, and the next save goes on top of the list shown.
    if (result === 'done') setEditing(null);
    else if (result === 'conflict') {
      setEditing((e) => e && { ...e, revision: cases.latestRevision() });
    }
  }

  const title = (
    <>
      <ClipboardCheck size={14} className="shrink-0 text-gray-400" aria-hidden />
      <span className={chat ? 'text-sm font-medium text-gray-100' : ''}>Acceptance cases</span>
      <span
        data-testid="acceptance-cases-state"
        className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium normal-case tracking-normal ${STATE_CLASS[state]}`}
      >
        {state === 'drafting' ? <Loader2 size={11} className="animate-spin" aria-hidden /> : null}
        {acceptanceCaseStateLabel(list)}
      </span>
      {chat && list.cases.length > 0 ? (
        <span className="text-xs text-gray-500">
          {list.cases.length} {list.cases.length === 1 ? 'case' : 'cases'}
        </span>
      ) : null}
    </>
  );

  const form = editing ? (
    <CaseForm
      editing={editing}
      busy={busy}
      onChange={(fields) => setEditing({ ...editing, fields })}
      onSave={() => void saveCase()}
      onCancel={() => setEditing(null)}
    />
  ) : null;
  const formInList = !!editing && list.cases.some((c) => c.id === editing.id);

  const rowActions = (item: AcceptanceCase, index: number) =>
    canEdit ? (
      <div className="flex shrink-0 items-center">
        <button
          type="button"
          aria-label={`Move up: ${item.title}`}
          title="Move up"
          disabled={locked || index === 0}
          onClick={() => void cases.save(withMovedCase(list.cases, item.id, -1))}
          className={ICON_BUTTON}
        >
          <ArrowUp size={13} />
        </button>
        <button
          type="button"
          aria-label={`Move down: ${item.title}`}
          title="Move down"
          disabled={locked || index === list.cases.length - 1}
          onClick={() => void cases.save(withMovedCase(list.cases, item.id, 1))}
          className={ICON_BUTTON}
        >
          <ArrowDown size={13} />
        </button>
        <button
          type="button"
          aria-label={`Edit: ${item.title}`}
          title="Edit"
          disabled={locked}
          onClick={() =>
            setEditing({
              id: item.id,
              fields: acceptanceCaseFields(item),
              revision: list.revision,
            })
          }
          className={ICON_BUTTON}
        >
          <Pencil size={13} />
        </button>
        <button
          type="button"
          aria-label={`Remove: ${item.title}`}
          title={
            list.cases.length === 1
              ? 'A list needs at least one case. Mark it as not needed instead.'
              : 'Remove'
          }
          disabled={locked || list.cases.length === 1}
          onClick={() => void cases.save(withoutCase(list.cases, item.id))}
          className={ICON_BUTTON}
        >
          <Trash2 size={13} />
        </button>
      </div>
    ) : null;

  const body = (
    <div className="space-y-2">
      {state === 'none' ? (
        <p className="text-xs text-gray-500">
          What the change must do, agreed before it is built. There are no cases yet.
        </p>
      ) : null}
      {state === 'drafting' ? (
        <p className="text-xs text-sky-300" role="status">
          A session is writing the cases. They appear here when it is done.
        </p>
      ) : null}
      {decision ? (
        <p className="text-xs text-gray-400" data-testid="acceptance-cases-decision">
          {decision}
          {list.decision ? `, ${new Date(list.decision.at).toLocaleString()}` : ''}
        </p>
      ) : null}
      {stale ? (
        <p
          className="rounded-lg border border-orange-800/60 bg-orange-950/30 px-2.5 py-1.5 text-xs text-orange-200"
          data-testid="acceptance-cases-stale"
        >
          {stale}
        </p>
      ) : null}
      {list.draftError && state !== 'drafting' ? (
        <p
          className="rounded-lg border border-red-800/60 bg-red-950/30 px-2.5 py-1.5 text-xs text-red-300"
          data-testid="acceptance-cases-draft-error"
        >
          Drafting failed: {list.draftError}
        </p>
      ) : null}
      {list.noCasesReason ? (
        <p className="whitespace-pre-wrap break-words text-xs text-gray-300">
          {nothingToTest ? 'Nothing to test: ' : 'Reason: '}
          {list.noCasesReason}
        </p>
      ) : null}
      {list.cases.map((item, index) =>
        editing?.id === item.id ? (
          <div key={item.id}>{form}</div>
        ) : (
          <CaseRow key={item.id} item={item} actions={rowActions(item, index)} />
        ),
      )}
      {formInList ? null : form}
    </div>
  );

  const messages = (
    <>
      {notice ? (
        <p role="alert" className="text-xs text-amber-300" data-testid="acceptance-cases-notice">
          {notice}
          {editing ? ' Your text is still in the form; save again to apply it.' : ''}
        </p>
      ) : null}
      {cases.confirmRedraft ? (
        <div
          role="alert"
          data-testid="acceptance-cases-confirm-redraft"
          className="rounded-lg border border-amber-700/60 bg-amber-950/30 px-2.5 py-2 text-xs text-amber-200"
        >
          <p>
            This list is already decided. Drafting again replaces it, and it needs a new approval.
          </p>
          <div className="mt-2 flex gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void cases.draft(true)}
              className={PRIMARY_BUTTON}
            >
              Draft again
            </button>
            <button type="button" onClick={cases.cancelRedraft} className={SECONDARY_BUTTON}>
              Keep this list
            </button>
          </div>
        </div>
      ) : null}
      {reason !== null ? (
        <form
          className="space-y-2"
          onSubmit={async (e) => {
            e.preventDefault();
            if ((await cases.markNotNeeded(reason)) === 'done') setReason(null);
          }}
        >
          <textarea
            autoFocus
            rows={2}
            value={reason}
            maxLength={LIMITS.reason}
            onChange={(e) => setReason(e.target.value)}
            aria-label="Why no cases are needed (optional)"
            placeholder="Why no cases are needed (optional)"
            className={FIELD_CLASS}
          />
          <div className="flex gap-2">
            <button type="submit" disabled={busy} className={PRIMARY_BUTTON}>
              Mark as not needed
            </button>
            <button type="button" onClick={() => setReason(null)} className={SECONDARY_BUTTON}>
              Cancel
            </button>
          </div>
        </form>
      ) : null}
    </>
  );

  const actions =
    canEdit && reason === null ? (
      <div className="flex flex-wrap items-center gap-2" data-testid="acceptance-cases-actions">
        {canApprove ? (
          <button
            type="button"
            disabled={locked}
            onClick={() => void cases.approve()}
            className={PRIMARY_BUTTON}
          >
            Approve
          </button>
        ) : null}
        <button
          type="button"
          disabled={locked || list.cases.length >= LIMITS.cases}
          onClick={() => {
            setEditing({ id: null, fields: EMPTY_CASE_FIELDS, revision: list.revision });
          }}
          className={`inline-flex items-center gap-1 ${SECONDARY_BUTTON}`}
        >
          <Plus size={12} aria-hidden />
          Add case
        </button>
        {state === 'not_needed' ? null : (
          <button
            type="button"
            disabled={locked}
            onClick={() => setReason(list.noCasesReason ?? '')}
            className={nothingToTest ? PRIMARY_BUTTON : SECONDARY_BUTTON}
          >
            Mark as not needed
          </button>
        )}
        {state === 'drafting' ? null : (
          <button
            type="button"
            disabled={locked || cases.draftUnavailable}
            onClick={() => void cases.draft()}
            className={SECONDARY_BUTTON}
          >
            {state === 'none' ? 'Draft cases' : 'Draft cases again'}
          </button>
        )}
        {cases.draftUnavailable ? (
          <span className="text-xs text-gray-500">Drafting is not available yet.</span>
        ) : null}
        {busy ? <Loader2 size={13} className="animate-spin text-gray-500" aria-hidden /> : null}
      </div>
    ) : null;

  if (!chat) {
    return (
      <section data-testid="acceptance-cases-section" className="space-y-2">
        <h3 className="flex flex-wrap items-center gap-2 text-xs font-medium uppercase tracking-wider text-gray-500">
          {title}
        </h3>
        {body}
        {messages}
        {actions}
      </section>
    );
  }

  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <section
      data-testid="acceptance-cases-chat"
      aria-label="Acceptance cases"
      className="mx-3 mb-2 rounded-lg border border-gray-700/70 bg-gray-900/70"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full flex-wrap items-center gap-2 px-3 py-2 text-left"
      >
        <Chevron size={14} className="shrink-0 text-gray-500" aria-hidden />
        {title}
      </button>
      {open ? (
        <div className="space-y-2 border-t border-gray-800 px-3 py-2">
          <div className="max-h-[min(40vh,24rem)] overflow-y-auto">{body}</div>
          {messages}
          {actions}
        </div>
      ) : null}
    </section>
  );
}
