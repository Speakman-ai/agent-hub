import { workbenchOverlay } from './codeview/workbenchOverlay';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CalendarDays,
  Check,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  ListPlus,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Ticket,
  X,
} from 'lucide-react';
import { api } from '../utils/api';
import { buildCalendarTodoDraft } from '@shared/utils/captureTodo';
import { buildCalendarCardDraft, type CaptureCardDraft } from '@shared/utils/captureCard';
import CaptureToTicketModal from './CaptureToTicketModal';
import CalendarMonthView from './CalendarMonthView';
import {
  CALENDAR_EVENTS_SCOPE,
  hasCalendarScope,
  type GoogleStatusLike,
} from '../utils/googleSurface';
import {
  addMonths,
  CALENDAR_VIEW_KEY,
  CALENDAR_VIEW_LABELS,
  CALENDAR_VIEW_MODES,
  defaultCalendarRange,
  listViewLabel,
  listViewRange,
  monthGridRange,
  parseCalendarView,
  shiftListAnchor,
  startOfDay,
  startOfMonth,
  eventTimeLabel,
  localTimeZone,
  type CalendarEventLike,
  type CalendarViewMode,
} from '@shared/utils/calendarEvents';
import {
  CALENDAR_HIDDEN_ACCOUNTS_KEY,
  defaultGoogleAccount,
  effectiveHiddenAccounts,
  googleAccountColor,
  googleAccountParam,
  linkedGoogleAccounts,
  mergeAccountEvents,
  parseHiddenAccounts,
  toggleHiddenAccount,
  withoutHiddenAccounts,
  type AccountTagged,
  type GoogleAccountFetchFailure,
  type GoogleStatusWithAccounts,
  type LinkedGoogleAccount,
} from '@shared/utils/googleAccounts';
import {
  CALENDAR_LIST_READONLY_SCOPE,
  CALENDAR_VISIBILITY_KEY,
  calendarCount,
  calendarFailureText,
  calendarLoadWarning,
  calendarSourcesKey,
  fetchAcrossCalendars,
  isCalendarVisible,
  loadAccountCalendars,
  parseCalendarVisibility,
  toggleCalendarVisibility,
  withCalendarMeta,
  withoutHiddenCalendars,
  type AccountCalendars,
  type CalendarTag,
  type CalendarVisibility,
  type GoogleCalendarEntry,
} from '@shared/utils/googleCalendars';

export { CALENDAR_EVENTS_SCOPE, defaultCalendarRange };

const AGENDA_MAX_RESULTS = 100;
// A busy six-week grid can exceed the agenda's cap; Google allows up to 2500.
export const MONTH_MAX_RESULTS = 500;

type GoogleStatus = NonNullable<GoogleStatusLike> & GoogleStatusWithAccounts;

type CalendarEvent = AccountTagged<CalendarEventLike & { id: string | null }> &
  Partial<CalendarTag>;

function readHiddenAccounts(): string[] {
  try {
    return parseHiddenAccounts(window.localStorage.getItem(CALENDAR_HIDDEN_ACCOUNTS_KEY));
  } catch {
    return [];
  }
}

function writeHiddenAccounts(ids: string[]) {
  try {
    window.localStorage.setItem(CALENDAR_HIDDEN_ACCOUNTS_KEY, JSON.stringify(ids));
  } catch {
    // Storage unavailable (private mode): the toggle still applies for this visit.
  }
}

function readCalendarView(): CalendarViewMode {
  try {
    return parseCalendarView(window.localStorage.getItem(CALENDAR_VIEW_KEY));
  } catch {
    return 'month';
  }
}

function writeCalendarView(view: CalendarViewMode) {
  try {
    window.localStorage.setItem(CALENDAR_VIEW_KEY, view);
  } catch {
    // Storage unavailable (private mode): the choice still applies for this visit.
  }
}

function readCalendarVisibility(): CalendarVisibility {
  try {
    return parseCalendarVisibility(window.localStorage.getItem(CALENDAR_VISIBILITY_KEY));
  } catch {
    return {};
  }
}

function writeCalendarVisibility(visibility: CalendarVisibility) {
  try {
    window.localStorage.setItem(CALENDAR_VISIBILITY_KEY, JSON.stringify(visibility));
  } catch {
    // Storage unavailable (private mode): the toggle still applies for this visit.
  }
}

/** Each account's calendars, or its primary alone when they can't be listed. */
function listCalendarsAcrossAccounts(accounts: LinkedGoogleAccount[]) {
  return loadAccountCalendars(accounts, (account) =>
    api.listGoogleCalendars({ account: googleAccountParam(account) }),
  );
}

/** Read every calendar's events and tag them with their account and calendar. */
async function listEventsAcrossCalendars(
  sources: AccountCalendars[],
  query: { timeMin: string; timeMax: string; maxResults: number },
) {
  return fetchAcrossCalendars<CalendarEventLike & { id: string | null }>(
    sources,
    async (account, calendar) => {
      const body = await api.listGoogleCalendarEvents({
        ...query,
        timeZone: localTimeZone(),
        account: googleAccountParam(account),
        calendarId: calendar.id === 'primary' ? undefined : calendar.id,
      });
      return body?.events || [];
    },
  );
}

/** Where an event is written: the calendar it came from, else the primary. */
function eventCalendarId(event: CalendarEvent | null | undefined) {
  return event?.calendarId || 'primary';
}

type EventFormState = {
  summary: string;
  location: string;
  description: string;
  allDay: boolean;
  startDate: string;
  endDate: string;
  startDateTime: string;
  endDateTime: string;
  timeZone: string;
};

function pad(n: number) {
  return String(n).padStart(2, '0');
}

function addDays(date: Date, days: number) {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}

function localDate(date: Date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function localDateTime(date: Date) {
  return `${localDate(date)}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function parseEventDateTime(value: string | undefined | null) {
  if (!value) return '';
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value) && !/(Z|[+-]\d{2}:\d{2})$/.test(value)) {
    return value.slice(0, 16);
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value.slice(0, 16);
  return localDateTime(date);
}

function defaultFormState(): EventFormState {
  const now = new Date();
  const start = new Date(now);
  start.setMinutes(0, 0, 0);
  start.setHours(start.getHours() + 1);
  const end = new Date(start);
  end.setHours(end.getHours() + 1);
  const tomorrow = addDays(now, 1);
  return {
    summary: '',
    location: '',
    description: '',
    allDay: false,
    startDate: localDate(now),
    endDate: localDate(tomorrow),
    startDateTime: localDateTime(start),
    endDateTime: localDateTime(end),
    timeZone: localTimeZone(),
  };
}

function formFromEvent(event: CalendarEvent): EventFormState {
  const base = defaultFormState();
  const allDay = !!event.start?.date;
  return {
    ...base,
    summary: event.summary || '',
    location: event.location || '',
    description: event.description || '',
    allDay,
    startDate: event.start?.date || base.startDate,
    endDate: event.end?.date || base.endDate,
    startDateTime: parseEventDateTime(event.start?.dateTime) || base.startDateTime,
    endDateTime: parseEventDateTime(event.end?.dateTime) || base.endDateTime,
    timeZone: event.start?.timeZone || event.end?.timeZone || base.timeZone,
  };
}

function withSeconds(value: string) {
  return value.length === 16 ? `${value}:00` : value;
}

export function buildCalendarEventInput(form: EventFormState) {
  return {
    summary: form.summary.trim(),
    location: form.location.trim() || undefined,
    description: form.description.trim() || undefined,
    start: form.allDay
      ? { date: form.startDate }
      : { dateTime: withSeconds(form.startDateTime), timeZone: form.timeZone.trim() || 'UTC' },
    end: form.allDay
      ? { date: form.endDate }
      : { dateTime: withSeconds(form.endDateTime), timeZone: form.timeZone.trim() || 'UTC' },
  };
}

export function CalendarEventModal({
  event,
  accounts,
  saving,
  error,
  onCancel,
  onSubmit,
}: {
  event: CalendarEvent | null;
  /** Accounts that can hold the event; a new event asks which one when there are several. */
  accounts: LinkedGoogleAccount[];
  saving: boolean;
  error: string | null;
  onCancel: () => void;
  onSubmit: (form: EventFormState, accountId: string) => void;
}) {
  const [form, setForm] = useState<EventFormState>(() =>
    event ? formFromEvent(event) : defaultFormState(),
  );
  const [accountId, setAccountId] = useState<string>(
    () => event?.accountId ?? defaultGoogleAccount(accounts)?.accountId ?? '',
  );
  const accountEmail =
    accounts.find((a) => a.accountId === accountId)?.email || event?.accountEmail || '';
  // Events from calendars shared with read access can be viewed, not saved.
  const readOnly = !!event && event.calendarWritable === false;
  const calendarLabel = event?.calendarName || 'Primary calendar';

  const setField = (field: keyof EventFormState, value: string | boolean) => {
    setForm((current) => ({ ...current, [field]: value }));
  };

  const valid =
    form.summary.trim() &&
    (form.allDay ? form.startDate && form.endDate : form.startDateTime && form.endDateTime);

  return (
    <div
      {...workbenchOverlay}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
    >
      <div className="w-full max-w-xl rounded-lg border border-gray-700 bg-gray-900 shadow-xl">
        <div className="flex items-center justify-between border-b border-gray-800 px-4 py-3">
          <div>
            <h3 className="text-sm font-semibold text-white">
              {readOnly ? 'Event' : event ? 'Edit event' : 'Create event'}
            </h3>
            <p className="text-xs text-gray-500">
              {calendarLabel}
              {accountEmail ? ` · ${accountEmail}` : ''}
              {readOnly ? ' · read-only' : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            className="rounded p-2 text-gray-400 hover:bg-gray-800 hover:text-white"
            aria-label="Close event modal"
          >
            <X size={16} />
          </button>
        </div>
        <form
          className="space-y-4 p-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (valid && !readOnly) onSubmit(form, accountId);
          }}
        >
          <fieldset disabled={readOnly} className="space-y-4">
            {!event && accounts.length > 1 && (
              <label className="block">
                <span className="text-xs text-gray-400">Account</span>
                <select
                  value={accountId}
                  onChange={(e) => setAccountId(e.target.value)}
                  aria-label="Account"
                  className="mt-1 w-full rounded border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-white outline-none focus:border-blue-500"
                >
                  {accounts.map((a) => (
                    <option key={a.accountId} value={a.accountId}>
                      {a.email}
                      {a.isDefault ? ' (default)' : ''}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="block">
              <span className="text-xs text-gray-400">Title</span>
              <input
                value={form.summary}
                onChange={(e) => setField('summary', e.target.value)}
                className="mt-1 w-full rounded border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-white outline-none focus:border-blue-500"
                autoFocus
              />
            </label>
            <div className="flex items-center gap-2">
              <input
                id="calendar-all-day"
                type="checkbox"
                checked={form.allDay}
                onChange={(e) => setField('allDay', e.target.checked)}
                className="h-4 w-4 rounded border-gray-700 bg-gray-950"
              />
              <label htmlFor="calendar-all-day" className="text-sm text-gray-300">
                All day
              </label>
            </div>
            {form.allDay ? (
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block">
                  <span className="text-xs text-gray-400">Start date</span>
                  <input
                    type="date"
                    value={form.startDate}
                    onChange={(e) => setField('startDate', e.target.value)}
                    className="mt-1 w-full rounded border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-white outline-none focus:border-blue-500"
                  />
                </label>
                <label className="block">
                  <span className="text-xs text-gray-400">End date</span>
                  <input
                    type="date"
                    value={form.endDate}
                    onChange={(e) => setField('endDate', e.target.value)}
                    className="mt-1 w-full rounded border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-white outline-none focus:border-blue-500"
                  />
                </label>
              </div>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block">
                  <span className="text-xs text-gray-400">Starts</span>
                  <input
                    type="datetime-local"
                    value={form.startDateTime}
                    onChange={(e) => setField('startDateTime', e.target.value)}
                    className="mt-1 w-full rounded border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-white outline-none focus:border-blue-500"
                  />
                </label>
                <label className="block">
                  <span className="text-xs text-gray-400">Ends</span>
                  <input
                    type="datetime-local"
                    value={form.endDateTime}
                    onChange={(e) => setField('endDateTime', e.target.value)}
                    className="mt-1 w-full rounded border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-white outline-none focus:border-blue-500"
                  />
                </label>
                <label className="block sm:col-span-2">
                  <span className="text-xs text-gray-400">Time zone</span>
                  <input
                    value={form.timeZone}
                    onChange={(e) => setField('timeZone', e.target.value)}
                    className="mt-1 w-full rounded border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-white outline-none focus:border-blue-500"
                  />
                </label>
              </div>
            )}
            <label className="block">
              <span className="text-xs text-gray-400">Location</span>
              <input
                value={form.location}
                onChange={(e) => setField('location', e.target.value)}
                className="mt-1 w-full rounded border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-white outline-none focus:border-blue-500"
              />
            </label>
            <label className="block">
              <span className="text-xs text-gray-400">Description</span>
              <textarea
                value={form.description}
                onChange={(e) => setField('description', e.target.value)}
                rows={4}
                className="mt-1 w-full resize-none rounded border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-white outline-none focus:border-blue-500"
              />
            </label>
          </fieldset>
          {error && (
            <div className="rounded border border-red-500/30 bg-red-500/10 p-2 text-xs text-red-300">
              {error}
            </div>
          )}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={onCancel}
              className="rounded border border-gray-700 px-3 py-2 text-sm text-gray-300 hover:bg-gray-800"
            >
              {readOnly ? 'Close' : 'Cancel'}
            </button>
            {!readOnly && (
              <button
                type="submit"
                disabled={!valid || saving}
                className="inline-flex items-center gap-2 rounded bg-blue-600 px-3 py-2 text-sm font-medium text-white hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {saving ? <Loader2 size={14} className="animate-spin" /> : null}
                {event ? 'Save changes' : 'Create event'}
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}

export default function CalendarAgendaPage({
  onOpenConnectionsSettings,
}: {
  onOpenConnectionsSettings?: () => void;
}) {
  const [status, setStatus] = useState<GoogleStatus | null>(null);
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [eventsLoading, setEventsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Partial load: some calendars (or a whole calendar list) are missing.
  const [warning, setWarning] = useState<string | null>(null);
  const [oauthBusy, setOauthBusy] = useState(false);
  const [modalEvent, setModalEvent] = useState<CalendarEvent | null | undefined>(undefined);
  const [modalError, setModalError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // Per-event capture state: the id being captured, and the id just captured (for
  // a transient "Added" confirmation on the button).
  const [capturingId, setCapturingId] = useState<string | null>(null);
  const [capturedId, setCapturedId] = useState<string | null>(null);
  // The direct-to-ticket capture path opens a project/column picker seeded with
  // this draft (spec CAPTURE-PROVENANCE); null when the picker is closed.
  const [ticketDraft, setTicketDraft] = useState<CaptureCardDraft | null>(null);
  const [view, setViewState] = useState<CalendarViewMode>(readCalendarView);
  // The week or day the list shows; month mode keeps it for when the list returns.
  const [listAnchor, setListAnchor] = useState(() => startOfDay(new Date()));
  const listMode = view === 'day' ? 'day' : 'week';
  const range = useMemo(() => listViewRange(listMode, listAnchor), [listMode, listAnchor]);
  const rangeRef = useRef(range);
  const [month, setMonth] = useState(() => startOfMonth(new Date()));
  const [monthEvents, setMonthEvents] = useState<CalendarEvent[]>([]);
  const [monthLoading, setMonthLoading] = useState(false);
  const [monthError, setMonthError] = useState<string | null>(null);
  const [monthReload, setMonthReload] = useState(0);
  // Accounts whose events failed to load; the others still render.
  const [accountFailures, setAccountFailures] = useState<
    Array<GoogleAccountFetchFailure & { calendar?: GoogleCalendarEntry }>
  >([]);
  const [hiddenAccounts, setHiddenAccounts] = useState<string[]>(readHiddenAccounts);
  // Every readable account's calendars; the month grid reads the same set.
  const [calendarSources, setCalendarSources] = useState<AccountCalendars[]>([]);
  const [calendarVisibility, setCalendarVisibility] =
    useState<CalendarVisibility>(readCalendarVisibility);

  const accounts = useMemo(() => linkedGoogleAccounts(status), [status]);
  const calendarAccounts = useMemo(() => accounts.filter((a) => hasCalendarScope(a)), [accounts]);
  // Stable dependency for the month fetch: re-read only when the set changes.
  const calendarSourceKey = calendarSourcesKey(calendarSources);

  // Only the newest agenda load and the modal session a save started in may
  // commit state; an overlapping refresh or a reopened modal must not be
  // overwritten by a slower, older completion.
  const loadSeq = useRef(0);
  const modalSession = useRef(0);
  const showModal = (event: CalendarEvent | null | undefined) => {
    modalSession.current += 1;
    setModalError(null);
    setSaving(false);
    setModalEvent(event);
  };

  // Event requests for the list run on their own sequence, so a page change can
  // replace an in-flight read without cancelling the full load around it.
  const listSeq = useRef(0);
  const loadListEvents = useCallback(
    async (sources: AccountCalendars[], stillWanted: () => boolean = () => true) => {
      const id = ++listSeq.current;
      const latest = () => id === listSeq.current && stillWanted();
      setEventsLoading(true);
      try {
        const { items, failures } = await listEventsAcrossCalendars(sources, {
          ...rangeRef.current,
          maxResults: AGENDA_MAX_RESULTS,
        });
        if (!latest()) return;
        setEvents(mergeAccountEvents(items));
        setAccountFailures(failures);
        if (failures.length && failures.length === calendarCount(sources)) {
          setError(calendarFailureText(failures));
          setWarning(null);
        } else {
          setWarning(calendarLoadWarning(sources, failures));
        }
      } catch (err: any) {
        if (latest()) setError(err.message || 'Failed to load Calendar');
      } finally {
        if (id === listSeq.current) setEventsLoading(false);
      }
    },
    [],
  );

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    const current = () => seq === loadSeq.current;
    const listAtStart = listSeq.current;
    setError(null);
    setEventsLoading(true);
    try {
      const nextStatus: GoogleStatus = await api.getGoogleStatus();
      if (!current()) return;
      setStatus(nextStatus);
      const readable = linkedGoogleAccounts(nextStatus).filter((a) => hasCalendarScope(a));
      if (nextStatus.connected && readable.length) {
        const sources = await listCalendarsAcrossAccounts(readable);
        if (!current()) return;
        setCalendarSources(sources);
        // The page is usable now; the list read keeps its own spinner, and a
        // page change may replace it before it lands.
        setLoading(false);
        await loadListEvents(sources, current);
      } else {
        setWarning(null);
        setCalendarSources([]);
        setEvents([]);
        setAccountFailures([]);
      }
    } catch (err: any) {
      if (!current()) return;
      setError(err.message || 'Failed to load Calendar');
      setEvents([]);
    } finally {
      if (current()) {
        setLoading(false);
        // A list request started since owns the spinner and clears it itself.
        if (listSeq.current === listAtStart) setEventsLoading(false);
      }
    }
  }, [loadListEvents]);

  useEffect(() => {
    load();
  }, [load]);

  // Paging the list re-reads only its events; status and calendars stay put.
  useEffect(() => {
    if (rangeRef.current === range) return;
    rangeRef.current = range;
    if (!calendarSources.length) return;
    setError(null);
    loadListEvents(calendarSources);
    // calendarSources is read at the moment the range changes, not tracked.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [range, loadListEvents]);

  const setView = (next: CalendarViewMode) => {
    if (next === view) return;
    const today = new Date();
    if (next === 'month') {
      setMonth(startOfMonth(listAnchor));
    } else if (view === 'month') {
      // Land on the month being browsed: today when it is the current month, else its 1st.
      const sameMonth =
        month.getFullYear() === today.getFullYear() && month.getMonth() === today.getMonth();
      setListAnchor(sameMonth ? startOfDay(today) : month);
    }
    setViewState(next);
    writeCalendarView(next);
  };

  const calendarReady = !!status?.connected && calendarAccounts.length > 0;

  useEffect(() => {
    if (!calendarReady || !calendarSources.length) {
      setMonthEvents([]);
      setMonthError(null);
      return;
    }
    let cancelled = false;
    setMonthLoading(true);
    setMonthError(null);
    listEventsAcrossCalendars(calendarSources, {
      ...monthGridRange(month),
      maxResults: MONTH_MAX_RESULTS,
    })
      .then(({ items, failures }) => {
        if (cancelled) return;
        setMonthEvents(mergeAccountEvents(items));
        // Keep the error on the grid itself: month navigation only fires this
        // request, so the agenda banner above never sees the failure.
        setMonthError(failures.length ? calendarFailureText(failures) : null);
      })
      .finally(() => {
        if (!cancelled) setMonthLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // calendarSourceKey tracks calendarSources by value.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [calendarReady, calendarSourceKey, month, monthReload]);

  const toggleAccount = (accountId: string) => {
    setHiddenAccounts((current) => {
      const next = toggleHiddenAccount(current, accountId);
      writeHiddenAccounts(next);
      return next;
    });
  };
  const toggleCalendar = (accountId: string, calendar: GoogleCalendarEntry) => {
    setCalendarVisibility((current) => {
      const next = toggleCalendarVisibility(current, accountId, calendar);
      writeCalendarVisibility(next);
      return next;
    });
  };
  const multiAccount = accounts.length > 1;
  const multiCalendar = calendarCount(calendarSources) > 1;
  // Accounts that can only show their primary until the list scope is granted.
  const needsListScope = calendarSources.filter((s) => !s.listGranted);
  // With one account left the toggles are gone, so a stored hide must not apply.
  const hidden = effectiveHiddenAccounts(hiddenAccounts, accounts);
  // Calendar name, color and edit rights come from the current list, so the
  // agenda and the month grid always agree, whichever was fetched last.
  const visibleEvents = withCalendarMeta(
    withoutHiddenCalendars(
      withoutHiddenAccounts(events, hidden),
      calendarSources,
      calendarVisibility,
    ),
    calendarSources,
  );
  const visibleMonthEvents = withCalendarMeta(
    withoutHiddenCalendars(
      withoutHiddenAccounts(monthEvents, hidden),
      calendarSources,
      calendarVisibility,
    ),
    calendarSources,
  );
  const colorFor = (accountId: string) => googleAccountColor(accounts, accountId);
  // Google's own calendar color when there are several calendars, so the page
  // matches Google Calendar; otherwise the per-account color.
  const eventAccent = (event: CalendarEvent) =>
    (multiCalendar && event.calendarColor) || colorFor(event.accountId);
  const showAccents = multiAccount || multiCalendar;

  const refresh = () => {
    setMonthReload((n) => n + 1);
    return load();
  };

  const startOAuth = async (accountId?: string) => {
    setOauthBusy(true);
    setError(null);
    try {
      const returnTo = window.location.pathname + window.location.search + window.location.hash;
      const body = await api.startGoogleOAuth({
        returnTo,
        scopes: [CALENDAR_EVENTS_SCOPE, CALENDAR_LIST_READONLY_SCOPE],
        ...(accountId ? { accountId } : {}),
      });
      window.location.href = body.authorizeUrl;
    } catch (err: any) {
      setError(err.message || 'Failed to start Google consent');
      setOauthBusy(false);
    }
  };

  const saveEvent = async (form: EventFormState, accountId: string) => {
    const session = modalSession.current;
    const current = () => session === modalSession.current;
    setSaving(true);
    setModalError(null);
    try {
      const event = buildCalendarEventInput(form);
      // An edit stays on the account that owns the event; a new one goes to
      // the account picked in the modal.
      const account = (modalEvent?.id ? modalEvent.accountId : accountId) || undefined;
      if (modalEvent?.id) {
        await api.updateGoogleCalendarEvent(
          modalEvent.id,
          { calendarId: eventCalendarId(modalEvent), event },
          { account },
        );
      } else {
        await api.createGoogleCalendarEvent({ calendarId: 'primary', event }, { account });
      }
      // The event is saved either way; only close the modal it was saved from.
      if (current()) showModal(undefined);
      await refresh();
    } catch (err: any) {
      if (current()) setModalError(err.message || 'Failed to save event');
    } finally {
      if (current()) setSaving(false);
    }
  };

  const captureEvent = async (event: CalendarEvent) => {
    const key = event.id || event.summary || '';
    setCapturingId(key);
    setError(null);
    try {
      await api.createTodo(buildCalendarTodoDraft(event));
      setCapturedId(key);
      window.setTimeout(() => {
        setCapturedId((current) => (current === key ? null : current));
      }, 2000);
    } catch (err: any) {
      setError(err.message || 'Failed to add to todos');
    } finally {
      setCapturingId((current) => (current === key ? null : current));
    }
  };

  const connected = !!status?.connected;
  const configured = status?.serverConfigured !== false;
  const calendarEnabled = calendarAccounts.length > 0;

  let emptyState: {
    title: string;
    body: string;
    action: string | null;
    onAction: (() => void) | undefined;
  } | null = null;
  // Setup states replace every view; the rest only describe the list.
  let setupState = false;
  if (!configured && !connected) {
    emptyState = {
      title: 'Google is not configured',
      body: 'An Admin needs to add the Google OAuth app before Calendar can connect.',
      action: onOpenConnectionsSettings ? 'Open Connections' : null,
      onAction: onOpenConnectionsSettings,
    };
  } else if (!connected) {
    emptyState = {
      title: 'Connect Google to use Calendar',
      body: 'Calendar events stay server-side through the Google proxy. Connect your account to continue.',
      action: 'Connect Google',
      onAction: () => startOAuth(),
    };
  } else if (!calendarEnabled) {
    emptyState = {
      title: 'Enable Calendar access',
      body: `Connected as ${status?.email || 'Google account'}, but Calendar access has not been granted yet.`,
      action: 'Enable Calendar',
      onAction: () => startOAuth(defaultGoogleAccount(accounts)?.accountId || undefined),
    };
  }
  if (emptyState) setupState = true;
  else if (events.length && !visibleEvents.length && !eventsLoading) {
    emptyState = {
      title: multiCalendar ? 'All calendars hidden' : 'All accounts hidden',
      body: multiCalendar
        ? 'Turn a calendar back on above to see its events.'
        : 'Turn an account back on above to see its events.',
      action: null,
      onAction: undefined,
    };
  } else if (!events.length && !eventsLoading) {
    emptyState = {
      title: listMode === 'week' ? 'No events this week' : 'No events this day',
      body: 'Create an event or refresh after adding one in Google Calendar.',
      action: 'Create event',
      onAction: () => showModal(null),
    };
  }

  // The month grid renders its own empty days, so only setup states replace it.
  const shownEmpty = setupState || view !== 'month' ? emptyState : null;

  return (
    <div className="flex-1 overflow-y-auto bg-gray-950 p-4 md:p-6">
      <div className="mx-auto max-w-5xl">
        <div className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-blue-300">
              <CalendarDays size={14} />
              Calendar
            </div>
            <h2 className="mt-1 text-2xl font-semibold text-white">
              {view === 'month' ? 'Calendar' : 'Agenda'}
            </h2>
            <p className="mt-1 text-sm text-gray-400">
              {multiCalendar
                ? 'Events from the calendars you have checked in Google Calendar.'
                : multiAccount
                  ? 'Events from the primary calendar of each linked Google account.'
                  : 'Events from your primary Google Calendar.'}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {calendarReady && (
              <div
                role="group"
                aria-label="Calendar view"
                className="inline-flex overflow-hidden rounded border border-gray-700"
              >
                {CALENDAR_VIEW_MODES.map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => setView(mode)}
                    aria-pressed={view === mode}
                    className={`px-3 py-2 text-sm ${
                      view === mode ? 'bg-gray-700 text-white' : 'text-gray-300 hover:bg-gray-800'
                    }`}
                  >
                    {CALENDAR_VIEW_LABELS[mode]}
                  </button>
                ))}
              </div>
            )}
            <button
              type="button"
              onClick={refresh}
              disabled={eventsLoading}
              className="inline-flex items-center gap-2 rounded border border-gray-700 px-3 py-2 text-sm text-gray-300 hover:bg-gray-800 disabled:opacity-50"
            >
              <RefreshCw size={14} className={eventsLoading ? 'animate-spin' : ''} />
              Refresh
            </button>
            {connected && calendarEnabled && (
              <button
                type="button"
                onClick={() => showModal(null)}
                className="inline-flex items-center gap-2 rounded bg-blue-600 px-3 py-2 text-sm font-medium text-white hover:bg-blue-500"
              >
                <Plus size={14} />
                Create event
              </button>
            )}
          </div>
        </div>

        {error && (
          <div className="mb-4 flex items-start gap-2 rounded border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-200">
            <AlertCircle size={16} className="mt-0.5 flex-shrink-0" />
            {error}
          </div>
        )}
        {!error && warning && (
          <div
            role="status"
            className="mb-4 flex items-start gap-2 rounded border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-200"
          >
            <AlertCircle size={16} className="mt-0.5 flex-shrink-0" />
            {warning}
          </div>
        )}

        {!loading && connected && multiAccount && (
          <div className="mb-4 flex flex-wrap gap-2" aria-label="Calendar accounts">
            {accounts.map((account) => {
              const enabled = hasCalendarScope(account);
              const visible = enabled && !hidden.includes(account.accountId);
              const failed = accountFailures.find((f) => f.account.accountId === account.accountId);
              return (
                <div
                  key={account.accountId}
                  className="inline-flex items-center gap-2 rounded-full border border-gray-700 bg-gray-900 px-3 py-1 text-xs text-gray-300"
                  title={failed ? failed.error : account.email}
                >
                  <span
                    className="h-2.5 w-2.5 rounded-full"
                    style={{ backgroundColor: colorFor(account.accountId) }}
                  />
                  {enabled ? (
                    <label className="inline-flex cursor-pointer items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={visible}
                        onChange={() => toggleAccount(account.accountId)}
                        aria-label={`Show ${account.email}`}
                        className="h-3 w-3"
                      />
                      {account.email}
                    </label>
                  ) : (
                    <>
                      <span className="text-gray-500">{account.email}</span>
                      <button
                        type="button"
                        onClick={() => startOAuth(account.accountId)}
                        disabled={oauthBusy}
                        className="text-blue-300 hover:text-blue-200 disabled:opacity-50"
                      >
                        Enable
                      </button>
                    </>
                  )}
                  {failed && <AlertCircle size={12} className="text-red-400" />}
                </div>
              );
            })}
          </div>
        )}

        {!loading && connected && (multiCalendar || needsListScope.length > 0) && (
          <div className="mb-4 flex flex-wrap items-center gap-2" aria-label="Calendars">
            {/* A lone calendar gets no toggle; withoutHiddenCalendars never hides it. */}
            {(multiCalendar ? calendarSources : []).map((source) =>
              source.calendars.map((calendar) => {
                const accountId = source.account.accountId;
                const visible = isCalendarVisible(accountId, calendar, calendarVisibility);
                const failed = accountFailures.find(
                  (f) => f.account.accountId === accountId && f.calendar?.id === calendar.id,
                );
                return (
                  <label
                    key={`${accountId}|${calendar.id}`}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-gray-700 bg-gray-900 px-3 py-1 text-xs text-gray-300"
                    title={
                      failed
                        ? failed.error
                        : multiAccount
                          ? `${calendar.summary} · ${source.account.email}`
                          : calendar.summary
                    }
                  >
                    <input
                      type="checkbox"
                      checked={visible}
                      onChange={() => toggleCalendar(accountId, calendar)}
                      aria-label={`Show calendar ${calendar.summary}`}
                      className="h-3 w-3"
                      style={{ accentColor: calendar.backgroundColor || colorFor(accountId) }}
                    />
                    <span
                      className="h-2.5 w-2.5 rounded-full"
                      style={{ backgroundColor: calendar.backgroundColor || colorFor(accountId) }}
                    />
                    {calendar.summary}
                    {failed && <AlertCircle size={12} className="text-red-400" />}
                  </label>
                );
              }),
            )}
            {needsListScope.map((source) => (
              <button
                key={`list-scope-${source.account.accountId}`}
                type="button"
                onClick={() => startOAuth(source.account.accountId || undefined)}
                disabled={oauthBusy}
                className="inline-flex items-center gap-1 rounded-full border border-blue-500/40 px-3 py-1 text-xs text-blue-300 hover:bg-blue-500/10 disabled:opacity-50"
              >
                <ExternalLink size={12} />
                {multiAccount
                  ? `Show other calendars for ${source.account.email}`
                  : 'Show your other calendars'}
              </button>
            ))}
          </div>
        )}

        {!loading && calendarReady && view !== 'month' && (
          <div className="mb-3 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <h3 className="text-lg font-semibold text-white">
                {listViewLabel(listMode, listAnchor)}
              </h3>
              {eventsLoading && <Loader2 size={14} className="animate-spin text-gray-500" />}
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setListAnchor((a) => shiftListAnchor(listMode, a, -1))}
                aria-label={`Previous ${listMode}`}
                className="rounded border border-gray-700 p-1.5 text-gray-300 hover:bg-gray-800"
              >
                <ChevronLeft size={14} />
              </button>
              <button
                type="button"
                onClick={() => setListAnchor(startOfDay(new Date()))}
                className="rounded border border-gray-700 px-2 py-1 text-xs text-gray-300 hover:bg-gray-800"
              >
                Today
              </button>
              <button
                type="button"
                onClick={() => setListAnchor((a) => shiftListAnchor(listMode, a, 1))}
                aria-label={`Next ${listMode}`}
                className="rounded border border-gray-700 p-1.5 text-gray-300 hover:bg-gray-800"
              >
                <ChevronRight size={14} />
              </button>
            </div>
          </div>
        )}
        {loading ? (
          <div className="flex items-center gap-2 rounded-lg border border-gray-800 bg-gray-900 p-4 text-sm text-gray-400">
            <Loader2 size={16} className="animate-spin" />
            Loading Calendar...
          </div>
        ) : shownEmpty ? (
          <div className="rounded-lg border border-gray-800 bg-gray-900 p-6">
            <h3 className="text-lg font-semibold text-white">{shownEmpty.title}</h3>
            <p className="mt-2 max-w-2xl text-sm text-gray-400">{shownEmpty.body}</p>
            {shownEmpty.action && (
              <button
                type="button"
                onClick={shownEmpty.onAction}
                disabled={oauthBusy}
                className="mt-4 inline-flex items-center gap-2 rounded bg-blue-600 px-3 py-2 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-50"
              >
                {oauthBusy ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <ExternalLink size={14} />
                )}
                {shownEmpty.action}
              </button>
            )}
          </div>
        ) : view === 'month' ? null : (
          <div className="overflow-hidden rounded-lg border border-gray-800 bg-gray-900">
            {visibleEvents.map((event) => (
              <div
                key={`${event.accountId}:${eventCalendarId(event)}:${event.id || `${event.summary}-${eventTimeLabel(event)}`}`}
                className="flex gap-4 border-b border-gray-800 p-4 last:border-b-0"
                style={
                  showAccents ? { boxShadow: `inset 3px 0 0 ${eventAccent(event)}` } : undefined
                }
              >
                <div className="w-36 flex-shrink-0 text-sm text-gray-400">
                  {eventTimeLabel(event)}
                  {multiCalendar && event.calendarName ? (
                    <div className="mt-1 truncate text-xs text-gray-500">{event.calendarName}</div>
                  ) : (
                    multiAccount && (
                      <div className="mt-1 truncate text-xs text-gray-500">
                        {event.accountEmail}
                      </div>
                    )
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <h3 className="text-sm font-semibold text-white">
                        {event.summary || '(no title)'}
                      </h3>
                      {event.location && (
                        <p className="mt-1 text-xs text-gray-400">{event.location}</p>
                      )}
                    </div>
                    <div className="flex flex-shrink-0 items-center gap-2">
                      {(() => {
                        const key = event.id || event.summary || '';
                        const isCaptured = capturedId === key;
                        return (
                          <button
                            type="button"
                            onClick={() => captureEvent(event)}
                            disabled={capturingId === key}
                            title="Add to todos"
                            className="inline-flex items-center gap-1 rounded border border-gray-700 px-2 py-1 text-xs text-gray-300 hover:bg-gray-800 disabled:opacity-50"
                          >
                            {capturingId === key ? (
                              <Loader2 size={12} className="animate-spin" />
                            ) : isCaptured ? (
                              <Check size={12} className="text-emerald-400" />
                            ) : (
                              <ListPlus size={12} />
                            )}
                            {isCaptured ? 'Added' : 'Todo'}
                          </button>
                        );
                      })()}
                      <button
                        type="button"
                        onClick={() => setTicketDraft(buildCalendarCardDraft(event))}
                        title="Create ticket"
                        className="inline-flex items-center gap-1 rounded border border-gray-700 px-2 py-1 text-xs text-gray-300 hover:bg-gray-800"
                      >
                        <Ticket size={12} />
                        Ticket
                      </button>
                      {event.calendarWritable !== false && (
                        <button
                          type="button"
                          onClick={() => showModal(event)}
                          className="inline-flex items-center gap-1 rounded border border-gray-700 px-2 py-1 text-xs text-gray-300 hover:bg-gray-800"
                        >
                          <Pencil size={12} />
                          Edit
                        </button>
                      )}
                    </div>
                  </div>
                  {event.description && (
                    <p className="mt-2 whitespace-pre-wrap text-sm text-gray-300">
                      {event.description}
                    </p>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
        {!loading && calendarReady && view === 'month' && (
          <CalendarMonthView
            month={month}
            events={visibleMonthEvents}
            eventColor={showAccents ? eventAccent : undefined}
            loading={monthLoading}
            error={monthError}
            onRetry={() => setMonthReload((n) => n + 1)}
            onPrev={() => setMonth((m) => addMonths(m, -1))}
            onNext={() => setMonth((m) => addMonths(m, 1))}
            onToday={() => setMonth(startOfMonth(new Date()))}
            onSelectEvent={(event) => showModal(event)}
          />
        )}
      </div>
      {modalEvent !== undefined && (
        <CalendarEventModal
          event={modalEvent}
          accounts={calendarAccounts}
          saving={saving}
          error={modalError}
          onCancel={() => showModal(undefined)}
          onSubmit={saveEvent}
        />
      )}
      {ticketDraft && (
        <CaptureToTicketModal draft={ticketDraft} onClose={() => setTicketDraft(null)} />
      )}
    </div>
  );
}
