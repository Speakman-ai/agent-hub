#!/usr/bin/env bash
# apple-calendar.sh: drive Apple Calendar on this Mac through osascript (JXA).
#
#   apple-calendar.sh calendars
#   apple-calendar.sh events --from ISO --to ISO [--calendar NAME]
#   apple-calendar.sh create --calendar NAME --title TEXT --start ISO --end ISO \
#                            [--location TEXT] [--notes TEXT] [--all-day]
#   apple-calendar.sh update <eventUid> [--calendar NAME] [--title TEXT] [--start ISO] \
#                            [--end ISO] [--location TEXT] [--notes TEXT]
#   apple-calendar.sh delete <eventUid> [--calendar NAME] --confirm
#
# Every command prints JSON. calendars lists every calendar the Mac's Calendar
# app shows (iCloud, Google, Exchange, local, subscribed) with a writable flag.
# Times are ISO 8601: 2026-06-30T09:00:00-07:00, 2026-06-30T16:00:00Z, or a
# local 2026-06-30T09:00; a bare date 2026-06-30 is local midnight. events
# returns events overlapping the range. On update and delete, --calendar only
# narrows where the event is looked up. delete needs --confirm, given only
# after the human allowed it.
#
# Exit codes: 1 script error, 2 usage or not macOS, 3 Automation permission
# denied, 4 Calendar not reachable.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./_common.sh
source "$DIR/_common.sh"

usage() { apple_usage "${BASH_SOURCE[0]}"; }

ISO_RE='^[0-9]{4}-[0-9]{2}-[0-9]{2}([T ][0-9]{2}:[0-9]{2}(:[0-9]{2}(\.[0-9]+)?)?(Z|[+-][0-9]{2}:?[0-9]{2})?)?$'

require_iso() {
  # require_iso FLAG VALUE
  [[ "$2" =~ $ISO_RE ]] || apple_die 2 "apple-calendar: $1 must be an ISO 8601 date or time (e.g. 2026-06-30T09:00:00-07:00), got '$2'."
}

jxa_prelude() {
  cat <<'JXA'
var Cal = Application('Calendar');
function fail(msg) { throw new Error(msg); }
function iso(d) { try { return d ? d.toISOString() : null; } catch (e) { return null; } }
function parseIso(s, label) {
  // Every field is range-checked here: Date normalizes out-of-range parts
  // (Feb 30 becomes Mar 2, month 13 next January), which would schedule on a
  // different day than asked. A bare date or a time without an offset means
  // local time, as a person would read it.
  var m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|([+-])(\d{2}):?(\d{2}))?)?$/.exec(s || '');
  if (!m) fail('invalid ' + label + ' time: ' + s);
  var y = +m[1], mo = +m[2], d = +m[3], h = +(m[4] || 0), mi = +(m[5] || 0), se = +(m[6] || 0);
  var ms = m[7] ? Math.round(+('0.' + m[7]) * 1000) : 0;
  var daysInMonth = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  if (mo < 1 || mo > 12 || d < 1 || d > daysInMonth || h > 23 || mi > 59 || se > 59)
    fail('invalid ' + label + ' time: ' + s);
  var date;
  if (m[8]) {
    var offH = m[8] === 'Z' ? 0 : +m[10], offM = m[8] === 'Z' ? 0 : +m[11];
    if (offH > 14 || offM > 59) fail('invalid ' + label + ' time: ' + s);
    var sign = m[9] === '-' ? -1 : 1;
    date = new Date(Date.UTC(y, mo - 1, d, h, mi, se, ms) - sign * (offH * 60 + offM) * 60000);
  } else {
    date = new Date(y, mo - 1, d, h, mi, se, ms);
    // A local time skipped by a daylight saving change does not exist.
    if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d ||
        date.getHours() !== h || date.getMinutes() !== mi)
      fail('invalid ' + label + ' time (not a real local time): ' + s);
  }
  if (isNaN(date.getTime())) fail('invalid ' + label + ' time: ' + s);
  return date;
}
// The one place a time range is checked. Every command that reads or writes
// a range goes through it before touching Calendar: end before start is
// refused first, and only then may an all-day event whose end equals its
// start be read as that one day.
function resolveRange(start, end, allDay, what) {
  if (end.getTime() < start.getTime()) fail(what + ' ends before it starts');
  if (allDay && end.getTime() === start.getTime()) end = addLocalDays(start, 1);
  return { start: start, end: end };
}
// Calendar days, not 24-hour steps: a day across a daylight saving change is
// 23 or 25 hours long, and the next day must still start at local midnight.
function addLocalDays(d, n) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n,
    d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds());
}
function findCalendar(name) {
  var c = Cal.calendars.whose({ name: name })();
  if (!c.length) fail('calendar not found: ' + name);
  return c[0];
}
function findEvent(uid, calName) {
  var cals = calName ? [findCalendar(calName)] : Cal.calendars();
  for (var i = 0; i < cals.length; i++) {
    var ev = cals[i].events.whose({ uid: uid })();
    if (ev.length) return { ev: ev[0], cal: cals[i] };
  }
  fail('event not found: ' + uid);
}
function orNull(v) { return v === undefined || v === '' ? null : v; }
function eventJson(ev, calName) {
  return {
    uid: ev.uid(), title: ev.summary(), start: iso(ev.startDate()), end: iso(ev.endDate()),
    allDay: ev.alldayEvent(), location: orNull(ev.location()), notes: orNull(ev.description()),
    calendar: calName
  };
}
function requireWritable(cal) {
  if (!cal.writable()) fail('calendar is read-only: ' + cal.name());
}
JXA
}

jxa() { printf '%s\n%s\n' "$(jxa_prelude)" "$1"; }

cmd_calendars() {
  [[ $# -eq 0 ]] || apple_die 2 "apple-calendar calendars: unexpected arg: $1"
  apple_jxa "$(jxa "$(
    cat <<'JXA'
function run(argv) {
  return JSON.stringify(Cal.calendars().map(function (c) {
    var row = { name: c.name(), writable: c.writable(), description: null, id: null };
    try { row.description = orNull(c.description()); } catch (e) {}
    try { row.id = c.calendarIdentifier(); } catch (e) {}
    return row;
  }));
}
JXA
  )")"
}

cmd_events() {
  local from="" to="" calendar=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --from) from="${2:-}"; shift 2 ;;
      --to) to="${2:-}"; shift 2 ;;
      --calendar) calendar="${2:-}"; shift 2 ;;
      *) apple_die 2 "apple-calendar events: unknown arg: $1" ;;
    esac
  done
  require_iso --from "$from"
  require_iso --to "$to"
  apple_jxa "$(jxa "$(
    cat <<'JXA'
function run(argv) {
  var range = resolveRange(parseIso(argv[0], 'from'), parseIso(argv[1], 'to'), false, 'the --from/--to range');
  var from = range.start, to = range.end;
  var cals = argv[2] ? [findCalendar(argv[2])] : Cal.calendars();
  var rows = [];
  cals.forEach(function (c) {
    var name = c.name();
    var spec = c.events.whose({ _and: [{ startDate: { _lessThan: to } }, { endDate: { _greaterThan: from } }] });
    var uids = spec.uid(), titles = spec.summary(), starts = spec.startDate(), ends = spec.endDate();
    var allDay = spec.alldayEvent(), locs = spec.location();
    for (var i = 0; i < uids.length; i++) {
      rows.push({
        uid: uids[i], title: titles[i], start: iso(starts[i]), end: iso(ends[i]),
        allDay: allDay[i], location: orNull(locs[i]), calendar: name
      });
    }
  });
  rows.sort(function (a, b) { return (a.start || '').localeCompare(b.start || ''); });
  return JSON.stringify(rows);
}
JXA
  )")" "$from" "$to" "$calendar"
}

cmd_create() {
  local calendar="" title="" start="" end="" location="" notes="" allday=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --calendar) calendar="${2:-}"; shift 2 ;;
      --title) title="${2:-}"; shift 2 ;;
      --start) start="${2:-}"; shift 2 ;;
      --end) end="${2:-}"; shift 2 ;;
      --location) location="${2:-}"; shift 2 ;;
      --notes) notes="${2:-}"; shift 2 ;;
      --all-day) allday=1; shift ;;
      *) apple_die 2 "apple-calendar create: unknown arg: $1" ;;
    esac
  done
  apple_require_value --calendar "$calendar"
  apple_require_value --title "$title"
  require_iso --start "$start"
  require_iso --end "$end"
  apple_jxa "$(jxa "$(
    cat <<'JXA'
function run(argv) {
  var cal = findCalendar(argv[0]);
  requireWritable(cal);
  var allDay = argv[6] === '1';
  var range = resolveRange(parseIso(argv[2], 'start'), parseIso(argv[3], 'end'), allDay, 'the event');
  var start = range.start, end = range.end;
  var props = { summary: argv[1], startDate: start, endDate: end, alldayEvent: allDay };
  if (argv[4]) props.location = argv[4];
  if (argv[5]) props.description = argv[5];
  var ev = Cal.Event(props);
  cal.events.push(ev);
  return JSON.stringify(eventJson(ev, cal.name()));
}
JXA
  )")" "$calendar" "$title" "$start" "$end" "$location" "$notes" "$allday"
}

cmd_update() {
  local uid="${1:-}" calendar="" title="" start="" end="" location="" notes=""
  local set_location="" set_notes=""
  [[ -n "$uid" && "$uid" != --* ]] || apple_die 2 "usage: apple-calendar update <eventUid> [--title TEXT] ..."
  shift
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --calendar) calendar="${2:-}"; shift 2 ;;
      --title) title="${2:-}"; shift 2 ;;
      --start) start="${2:-}"; shift 2 ;;
      --end) end="${2:-}"; shift 2 ;;
      --location) location="${2:-}"; set_location=1; shift 2 ;;
      --notes) notes="${2:-}"; set_notes=1; shift 2 ;;
      *) apple_die 2 "apple-calendar update: unknown arg: $1" ;;
    esac
  done
  [[ -z "$start" ]] || require_iso --start "$start"
  [[ -z "$end" ]] || require_iso --end "$end"
  [[ -n "$title$start$end$set_location$set_notes" ]] ||
    apple_die 2 "apple-calendar update: nothing to change (pass --title, --start, --end, --location or --notes)."
  apple_jxa "$(jxa "$(
    cat <<'JXA'
function run(argv) {
  var found = findEvent(argv[0], argv[1]), ev = found.ev;
  requireWritable(found.cal);
  // Check the whole result before writing anything, so a bad date never
  // leaves a half-updated event.
  var oldEnd = ev.endDate();
  var range = resolveRange(
    argv[3] ? parseIso(argv[3], 'start') : ev.startDate(),
    argv[4] ? parseIso(argv[4], 'end') : oldEnd,
    ev.alldayEvent(),
    'the event'
  );
  var setStart = !!argv[3], setEnd = !!argv[4] || range.end.getTime() !== oldEnd.getTime();
  if (argv[2]) ev.summary = argv[2];
  // Set the end first when moving later, so the event never ends before it starts.
  if (setStart && range.start.getTime() >= oldEnd.getTime()) {
    ev.endDate = range.end; ev.startDate = range.start;
  } else {
    if (setStart) ev.startDate = range.start;
    if (setEnd) ev.endDate = range.end;
  }
  if (argv[7] === '1') ev.location = argv[5];
  if (argv[8] === '1') ev.description = argv[6];
  return JSON.stringify(eventJson(ev, found.cal.name()));
}
JXA
  )")" "$uid" "$calendar" "$title" "$start" "$end" "$location" "$notes" "$set_location" "$set_notes"
}

cmd_delete() {
  local uid="${1:-}" calendar="" confirm=0
  [[ -n "$uid" && "$uid" != --* ]] || apple_die 2 "usage: apple-calendar delete <eventUid> [--calendar NAME] --confirm"
  shift
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --calendar) calendar="${2:-}"; shift 2 ;;
      --confirm) confirm=1; shift ;;
      *) apple_die 2 "apple-calendar delete: unknown arg: $1" ;;
    esac
  done
  apple_require_confirm delete "$confirm"
  apple_jxa "$(jxa "$(
    cat <<'JXA'
function run(argv) {
  var found = findEvent(argv[0], argv[1]);
  requireWritable(found.cal);
  var title = found.ev.summary();
  Cal.delete(found.ev);
  return JSON.stringify({ uid: argv[0], title: title, calendar: found.cal.name(), deleted: true });
}
JXA
  )")" "$uid" "$calendar"
}

main() {
  local cmd="${1:-}"
  case "$cmd" in
    "" | -h | --help | help) usage; exit 0 ;;
  esac
  shift
  apple_require_macos
  case "$cmd" in
    calendars) cmd_calendars "$@" ;;
    events) cmd_events "$@" ;;
    create) cmd_create "$@" ;;
    update) cmd_update "$@" ;;
    delete) cmd_delete "$@" ;;
    *) apple_die 2 "apple-calendar: unknown command: $cmd (see --help)" ;;
  esac
}

main "$@"
