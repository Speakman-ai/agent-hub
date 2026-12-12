#!/usr/bin/env bash
# apple-notes.sh: drive Apple Notes on this Mac through osascript (JXA).
#
#   apple-notes.sh folders
#   apple-notes.sh list    [--folder NAME] [--limit N]
#   apple-notes.sh search  <text> [--limit N]
#   apple-notes.sh read    <noteId>
#   apple-notes.sh create  --title TEXT --body TEXT [--folder NAME]
#   apple-notes.sh append  <noteId> --body TEXT
#   apple-notes.sh replace <noteId> --body TEXT [--title TEXT]
#   apple-notes.sh move    <noteId> --folder NAME
#   apple-notes.sh delete  <noteId> --confirm
#
# Every command prints JSON. Note ids look like x-coredata://.../ICNote/p123;
# take them from list or search. Bodies are plain text (newlines kept). A
# locked (password protected) note reads as {"id","name","locked":true,
# "error":"note is locked"} and cannot be changed. delete moves the note to
# Recently Deleted and needs --confirm, given only after the human allowed it.
#
# Exit codes: 1 script error, 2 usage or not macOS, 3 Automation permission
# denied, 4 Notes not reachable.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./_common.sh
source "$DIR/_common.sh"

usage() { apple_usage "${BASH_SOURCE[0]}"; }

# Helpers prepended to every JXA program below.
jxa_prelude() {
  cat <<'JXA'
var Notes = Application('Notes');
function fail(msg) { throw new Error(msg); }
function iso(d) { try { return d ? d.toISOString() : null; } catch (e) { return null; } }
function esc(s) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function toHtml(text) {
  return text.split(/\r?\n/).map(function (l) {
    return '<div>' + (l.length ? esc(l) : '<br>') + '</div>';
  }).join('');
}
function titleHtml(title) { return '<div><h1>' + esc(title) + '</h1></div>'; }
function findNote(id) {
  var n = Notes.notes.byId(id);
  try { n.name(); } catch (e) { fail('note not found: ' + id); }
  return n;
}
function isLocked(n) { try { return n.passwordProtected(); } catch (e) { return false; } }
function lockedResult(n) { return { id: n.id(), name: n.name(), locked: true, error: 'note is locked' }; }
function allFolders() {
  var out = [], seen = {};
  function walk(folders, account) {
    folders.forEach(function (f) {
      var id = f.id();
      if (seen[id]) return;
      seen[id] = true;
      out.push({ folder: f, account: account });
      try { walk(f.folders(), account); } catch (e) {}
    });
  }
  Notes.accounts().forEach(function (a) { walk(a.folders(), a.name()); });
  return out;
}
function findFolder(name) {
  var all = allFolders();
  for (var i = 0; i < all.length; i++) {
    if (all[i].folder.name() === name) return all[i].folder;
  }
  fail('folder not found: ' + name);
}
function containerName(n) { try { return n.container().name(); } catch (e) { return null; } }
JXA
}

jxa() { printf '%s\n%s\n' "$(jxa_prelude)" "$1"; }

cmd_folders() {
  [[ $# -eq 0 ]] || apple_die 2 "apple-notes folders: unexpected arg: $1"
  apple_jxa "$(jxa "$(
    cat <<'JXA'
function run(argv) {
  return JSON.stringify(allFolders().map(function (e) {
    return { id: e.folder.id(), name: e.folder.name(), account: e.account, notes: e.folder.notes.length };
  }));
}
JXA
  )")"
}

cmd_list() {
  local folder="" limit="50"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --folder) folder="${2:-}"; shift 2 ;;
      --limit) limit="${2:-}"; shift 2 ;;
      *) apple_die 2 "apple-notes list: unknown arg: $1" ;;
    esac
  done
  apple_require_int --limit "$limit"
  apple_jxa "$(jxa "$(
    cat <<'JXA'
function run(argv) {
  var folderName = argv[0], limit = parseInt(argv[1], 10);
  var folders = folderName
    ? [{ folder: findFolder(folderName) }]
    : allFolders().filter(function (e) { return e.folder.name() !== 'Recently Deleted'; });
  var rows = [];
  folders.forEach(function (e) {
    var f = e.folder, name = f.name();
    var ids = f.notes.id(), names = f.notes.name(), mods = f.notes.modificationDate();
    for (var i = 0; i < ids.length; i++) {
      rows.push({ id: ids[i], name: names[i], folder: name, modified: iso(mods[i]) });
    }
  });
  rows.sort(function (a, b) { return (b.modified || '').localeCompare(a.modified || ''); });
  return JSON.stringify(rows.slice(0, limit));
}
JXA
  )")" "$folder" "$limit"
}

cmd_search() {
  local text="" limit="20"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --limit) limit="${2:-}"; shift 2 ;;
      -*) apple_die 2 "apple-notes search: unknown arg: $1" ;;
      *) [[ -z "$text" ]] || apple_die 2 "apple-notes search: one search text only (quote it)."; text="$1"; shift ;;
    esac
  done
  apple_require_value "search text" "$text"
  apple_require_int --limit "$limit"
  apple_jxa "$(jxa "$(
    cat <<'JXA'
function run(argv) {
  var matches = Notes.notes.whose({ name: { _contains: argv[0] } });
  var ids = matches.id(), names = matches.name(), mods = matches.modificationDate();
  var rows = [];
  for (var i = 0; i < ids.length; i++) {
    rows.push({ id: ids[i], name: names[i], modified: iso(mods[i]) });
  }
  rows.sort(function (a, b) { return (b.modified || '').localeCompare(a.modified || ''); });
  rows = rows.slice(0, parseInt(argv[1], 10));
  rows.forEach(function (r) { r.folder = containerName(Notes.notes.byId(r.id)); });
  return JSON.stringify(rows);
}
JXA
  )")" "$text" "$limit"
}

cmd_read() {
  [[ $# -eq 1 ]] || apple_die 2 "usage: apple-notes read <noteId>"
  apple_jxa "$(jxa "$(
    cat <<'JXA'
function run(argv) {
  var n = findNote(argv[0]);
  if (isLocked(n)) return JSON.stringify(lockedResult(n));
  return JSON.stringify({
    id: n.id(), name: n.name(), folder: containerName(n),
    created: iso(n.creationDate()), modified: iso(n.modificationDate()),
    locked: false, body: n.plaintext()
  });
}
JXA
  )")" "$1"
}

cmd_create() {
  local title="" body="" folder=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --title) title="${2:-}"; shift 2 ;;
      --body) body="${2:-}"; shift 2 ;;
      --folder) folder="${2:-}"; shift 2 ;;
      *) apple_die 2 "apple-notes create: unknown arg: $1" ;;
    esac
  done
  apple_require_value --title "$title"
  apple_jxa "$(jxa "$(
    cat <<'JXA'
function run(argv) {
  var title = argv[0], body = argv[1], folderName = argv[2];
  var folder = folderName ? findFolder(folderName) : Notes.defaultAccount().defaultFolder();
  var n = Notes.make({ new: 'note', at: folder, withProperties: { body: titleHtml(title) + toHtml(body) } });
  return JSON.stringify({ id: n.id(), name: n.name(), folder: folder.name() });
}
JXA
  )")" "$title" "$body" "$folder"
}

# edit_note MODE NOTE_ID ARGS...: shared by append and replace.
edit_note() {
  local mode="$1" id="${2:-}" body="" title=""
  [[ -n "$id" && "$id" != --* ]] || apple_die 2 "usage: apple-notes $mode <noteId> --body TEXT"
  shift 2
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --body) body="${2:-}"; shift 2 ;;
      --title)
        [[ "$mode" == replace ]] || apple_die 2 "apple-notes append: --title is only for replace"
        title="${2:-}"; shift 2 ;;
      *) apple_die 2 "apple-notes $mode: unknown arg: $1" ;;
    esac
  done
  apple_require_value --body "$body"
  apple_jxa "$(jxa "$(
    cat <<'JXA'
function run(argv) {
  var mode = argv[0], n = findNote(argv[1]), body = argv[2], title = argv[3];
  if (isLocked(n)) return JSON.stringify(lockedResult(n));
  if (mode === 'append') {
    n.body = n.body() + toHtml(body);
  } else {
    n.body = titleHtml(title || n.name()) + toHtml(body);
  }
  return JSON.stringify({ id: n.id(), name: n.name(), modified: iso(n.modificationDate()) });
}
JXA
  )")" "$mode" "$id" "$body" "$title"
}

cmd_move() {
  local id="${1:-}" folder=""
  [[ -n "$id" && "$id" != --* ]] || apple_die 2 "usage: apple-notes move <noteId> --folder NAME"
  shift
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --folder) folder="${2:-}"; shift 2 ;;
      *) apple_die 2 "apple-notes move: unknown arg: $1" ;;
    esac
  done
  apple_require_value --folder "$folder"
  apple_jxa "$(jxa "$(
    cat <<'JXA'
function run(argv) {
  var n = findNote(argv[0]), folder = findFolder(argv[1]);
  Notes.move(n, { to: folder });
  return JSON.stringify({ id: n.id(), name: n.name(), folder: folder.name() });
}
JXA
  )")" "$id" "$folder"
}

cmd_delete() {
  local id="${1:-}" confirm=0
  [[ -n "$id" && "$id" != --* ]] || apple_die 2 "usage: apple-notes delete <noteId> --confirm"
  shift
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --confirm) confirm=1; shift ;;
      *) apple_die 2 "apple-notes delete: unknown arg: $1" ;;
    esac
  done
  apple_require_confirm delete "$confirm"
  apple_jxa "$(jxa "$(
    cat <<'JXA'
function run(argv) {
  var n = findNote(argv[0]), name = n.name();
  Notes.delete(n);
  return JSON.stringify({ id: argv[0], name: name, deleted: true });
}
JXA
  )")" "$id"
}

main() {
  local cmd="${1:-}"
  case "$cmd" in
    "" | -h | --help | help) usage; exit 0 ;;
  esac
  shift
  apple_require_macos
  case "$cmd" in
    folders) cmd_folders "$@" ;;
    list) cmd_list "$@" ;;
    search) cmd_search "$@" ;;
    read) cmd_read "$@" ;;
    create) cmd_create "$@" ;;
    append | replace) edit_note "$cmd" "$@" ;;
    move) cmd_move "$@" ;;
    delete) cmd_delete "$@" ;;
    *) apple_die 2 "apple-notes: unknown command: $cmd (see --help)" ;;
  esac
}

main "$@"
