#!/usr/bin/env bash
# apple-mail.sh: drive Apple Mail on this Mac through osascript (JXA).
#
#   apple-mail.sh accounts
#   apple-mail.sh list   [--mailbox NAME] [--account NAME] [--limit N] [--unread]
#   apple-mail.sh search <text> [--mailbox NAME] [--account NAME] [--limit N]
#   apple-mail.sh read   <messageId>
#   apple-mail.sh draft  --to ADDR [--to ADDR]... [--cc ADDR]... --subject TEXT --body TEXT
#   apple-mail.sh reply  <messageId> --body TEXT [--all]
#   apple-mail.sh send   --to ADDR [--to ADDR]... [--cc ADDR]... --subject TEXT --body TEXT --confirm
#   apple-mail.sh send   --reply-to <messageId> [--all] --body TEXT --confirm
#
# Every command prints JSON. Without --mailbox and --account, list and search
# read the unified Inbox; --account alone reads that account's inbox. search
# matches subject or sender. Message ids are Mail's numeric ids from list or
# search. draft and reply only save a draft (open in Mail for the human to
# review); nothing is sent. send is the only command that sends mail, and it
# needs --confirm, given only after the human allowed it.
#
# Exit codes: 1 script error, 2 usage or not macOS, 3 Automation permission
# denied, 4 Mail not reachable.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./_common.sh
source "$DIR/_common.sh"

usage() { apple_usage "${BASH_SOURCE[0]}"; }

jxa_prelude() {
  cat <<'JXA'
var Mail = Application('Mail');
function fail(msg) { throw new Error(msg); }
function iso(d) { try { return d ? d.toISOString() : null; } catch (e) { return null; } }
function lines(s) { return s ? s.split('\n').filter(function (x) { return x.length; }) : []; }
function findAccount(name) {
  var a = Mail.accounts.whose({ name: name })();
  if (!a.length) fail('account not found: ' + name);
  return a[0];
}
function byName(boxes, name) {
  var want = name.toLowerCase();
  for (var i = 0; i < boxes.length; i++) {
    if (boxes[i].name().toLowerCase() === want) return boxes[i];
  }
  return null;
}
function findMailbox(name, accountName) {
  if (!name && !accountName) return Mail.inbox;
  if (accountName) {
    var box = byName(findAccount(accountName).mailboxes(), name || 'inbox');
    if (!box) fail('mailbox not found in ' + accountName + ': ' + (name || 'Inbox'));
    return box;
  }
  var found = byName(Mail.mailboxes(), name);
  var accounts = Mail.accounts();
  for (var i = 0; !found && i < accounts.length; i++) found = byName(accounts[i].mailboxes(), name);
  if (!found) fail('mailbox not found: ' + name);
  return found;
}
function findMessage(idText) {
  var id = parseInt(idText, 10);
  if (isNaN(id)) fail('message id must be a number: ' + idText);
  var hit = Mail.inbox.messages.whose({ id: id })();
  if (hit.length) return hit[0];
  var boxes = Mail.mailboxes();
  Mail.accounts().forEach(function (a) { boxes = boxes.concat(a.mailboxes()); });
  for (var i = 0; i < boxes.length; i++) {
    hit = boxes[i].messages.whose({ id: id })();
    if (hit.length) return hit[0];
  }
  fail('message not found: ' + idText);
}
function where(m) {
  var out = { mailbox: null, account: null };
  try { var box = m.mailbox(); out.mailbox = box.name(); out.account = box.account().name(); } catch (e) {}
  return out;
}
function summary(m) {
  var w = where(m);
  return {
    id: m.id(), subject: m.subject(), from: m.sender(), date: iso(m.dateReceived()),
    read: m.readStatus(), mailbox: w.mailbox, account: w.account
  };
}
function firstN(spec, limit) {
  var count = spec.length, rows = [];
  for (var i = 0; i < count && rows.length < limit; i++) rows.push(summary(spec.at(i)));
  rows.sort(function (a, b) { return (b.date || '').localeCompare(a.date || ''); });
  return rows;
}
function addRecipients(msg, to, cc) {
  lines(to).forEach(function (a) { msg.toRecipients.push(Mail.ToRecipient({ address: a })); });
  lines(cc).forEach(function (a) { msg.ccRecipients.push(Mail.CcRecipient({ address: a })); });
}
function saveDraft(msg) {
  try { Mail.save(msg); } catch (e) {}
}
JXA
}

jxa() { printf '%s\n%s\n' "$(jxa_prelude)" "$1"; }

# Repeated --to / --cc values travel as one newline-joined argv entry.
join_lines() {
  local IFS=$'\n'
  printf '%s' "$*"
}

cmd_accounts() {
  [[ $# -eq 0 ]] || apple_die 2 "apple-mail accounts: unexpected arg: $1"
  apple_jxa "$(jxa "$(
    cat <<'JXA'
function run(argv) {
  return JSON.stringify(Mail.accounts().map(function (a) {
    return { id: a.id(), name: a.name(), emails: a.emailAddresses(), enabled: a.enabled() };
  }));
}
JXA
  )")"
}

cmd_list() {
  local mailbox="" account="" limit="20" unread=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --mailbox) mailbox="${2:-}"; shift 2 ;;
      --account) account="${2:-}"; shift 2 ;;
      --limit) limit="${2:-}"; shift 2 ;;
      --unread) unread=1; shift ;;
      *) apple_die 2 "apple-mail list: unknown arg: $1" ;;
    esac
  done
  apple_require_int --limit "$limit"
  apple_jxa "$(jxa "$(
    cat <<'JXA'
function run(argv) {
  var box = findMailbox(argv[0], argv[1]);
  var spec = argv[3] === '1' ? box.messages.whose({ readStatus: false }) : box.messages;
  return JSON.stringify(firstN(spec, parseInt(argv[2], 10)));
}
JXA
  )")" "$mailbox" "$account" "$limit" "$unread"
}

cmd_search() {
  local text="" mailbox="" account="" limit="20"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --mailbox) mailbox="${2:-}"; shift 2 ;;
      --account) account="${2:-}"; shift 2 ;;
      --limit) limit="${2:-}"; shift 2 ;;
      -*) apple_die 2 "apple-mail search: unknown arg: $1" ;;
      *) [[ -z "$text" ]] || apple_die 2 "apple-mail search: one search text only (quote it)."; text="$1"; shift ;;
    esac
  done
  apple_require_value "search text" "$text"
  apple_require_int --limit "$limit"
  apple_jxa "$(jxa "$(
    cat <<'JXA'
function run(argv) {
  var box = findMailbox(argv[1], argv[2]), text = argv[0];
  var spec = box.messages.whose({ _or: [{ subject: { _contains: text } }, { sender: { _contains: text } }] });
  return JSON.stringify(firstN(spec, parseInt(argv[3], 10)));
}
JXA
  )")" "$text" "$mailbox" "$account" "$limit"
}

cmd_read() {
  [[ $# -eq 1 ]] || apple_die 2 "usage: apple-mail read <messageId>"
  apple_require_int messageId "$1"
  apple_jxa "$(jxa "$(
    cat <<'JXA'
function run(argv) {
  var m = findMessage(argv[0]), row = summary(m);
  row.to = m.toRecipients.address();
  row.cc = m.ccRecipients.address();
  row.body = m.content();
  return JSON.stringify(row);
}
JXA
  )")" "$1"
}

# parse_compose ARGS...: fills the compose globals shared by draft and send.
C_TO=() C_CC=() C_SUBJECT="" C_BODY="" C_REPLY_TO="" C_ALL="" C_CONFIRM=0
parse_compose() {
  local verb="$1"
  shift
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --to) C_TO+=("${2:-}"); shift 2 ;;
      --cc) C_CC+=("${2:-}"); shift 2 ;;
      --subject) C_SUBJECT="${2:-}"; shift 2 ;;
      --body) C_BODY="${2:-}"; shift 2 ;;
      --reply-to) [[ "$verb" == send ]] || apple_die 2 "apple-mail $verb: unknown arg: $1"; C_REPLY_TO="${2:-}"; shift 2 ;;
      --all) [[ "$verb" == send ]] || apple_die 2 "apple-mail $verb: unknown arg: $1"; C_ALL=1; shift ;;
      --confirm) [[ "$verb" == send ]] || apple_die 2 "apple-mail $verb: unknown arg: $1"; C_CONFIRM=1; shift ;;
      *) apple_die 2 "apple-mail $verb: unknown arg: $1" ;;
    esac
  done
  apple_require_value --body "$C_BODY"
  local addr
  for addr in "${C_TO[@]+"${C_TO[@]}"}" "${C_CC[@]+"${C_CC[@]}"}"; do
    [[ "$addr" =~ ^[^@[:space:]\<\>,\;]+@[^@[:space:]\<\>,\;]+\.[^@[:space:]\<\>,\;]+$ ]] ||
      apple_die 2 "apple-mail $verb: '$addr' is not an email address (use one plain address per --to or --cc)."
  done
  if [[ -n "$C_REPLY_TO" ]]; then
    apple_require_int --reply-to "$C_REPLY_TO"
    [[ ${#C_TO[@]} -eq 0 && ${#C_CC[@]} -eq 0 && -z "$C_SUBJECT" ]] ||
      apple_die 2 "apple-mail send --reply-to: recipients and subject come from the original message; drop --to, --cc and --subject."
  else
    [[ ${#C_TO[@]} -gt 0 ]] || apple_die 2 "apple-mail $verb: at least one --to is required."
    apple_require_value --subject "$C_SUBJECT"
  fi
}

cmd_draft() {
  parse_compose draft "$@"
  apple_jxa "$(jxa "$(
    cat <<'JXA'
function run(argv) {
  var msg = Mail.OutgoingMessage({ subject: argv[2], content: argv[3], visible: true });
  Mail.outgoingMessages.push(msg);
  addRecipients(msg, argv[0], argv[1]);
  saveDraft(msg);
  return JSON.stringify({ draft: true, sent: false, to: lines(argv[0]), cc: lines(argv[1]), subject: argv[2] });
}
JXA
  )")" "$(join_lines "${C_TO[@]+"${C_TO[@]}"}")" "$(join_lines "${C_CC[@]+"${C_CC[@]}"}")" "$C_SUBJECT" "$C_BODY"
}

cmd_reply() {
  local id="${1:-}" body="" all=""
  [[ -n "$id" && "$id" != --* ]] || apple_die 2 "usage: apple-mail reply <messageId> --body TEXT [--all]"
  shift
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --body) body="${2:-}"; shift 2 ;;
      --all) all=1; shift ;;
      *) apple_die 2 "apple-mail reply: unknown arg: $1" ;;
    esac
  done
  apple_require_int messageId "$id"
  apple_require_value --body "$body"
  apple_jxa "$(jxa "$(
    cat <<'JXA'
function run(argv) {
  var orig = findMessage(argv[0]);
  var r = Mail.reply(orig, { openingWindow: true, replyToAll: argv[2] === '1' });
  r.content = argv[1];
  saveDraft(r);
  return JSON.stringify({ draft: true, sent: false, inReplyTo: orig.id(), subject: r.subject(), to: r.toRecipients.address() });
}
JXA
  )")" "$id" "$body" "$all"
}

cmd_send() {
  parse_compose send "$@"
  apple_require_confirm send "$C_CONFIRM"
  apple_jxa "$(jxa "$(
    cat <<'JXA'
function run(argv) {
  var msg;
  if (argv[4]) {
    var orig = findMessage(argv[4]);
    msg = Mail.reply(orig, { openingWindow: false, replyToAll: argv[5] === '1' });
    msg.content = argv[3];
  } else {
    msg = Mail.OutgoingMessage({ subject: argv[2], content: argv[3], visible: false });
    Mail.outgoingMessages.push(msg);
    addRecipients(msg, argv[0], argv[1]);
  }
  var to = msg.toRecipients.address(), subject = msg.subject();
  // send answers false when Mail refused it; some versions answer nothing on success.
  if (msg.send() === false) fail('Mail did not send the message (check the account in Mail)');
  return JSON.stringify({ sent: true, to: to, subject: subject, inReplyTo: argv[4] ? parseInt(argv[4], 10) : null });
}
JXA
  )")" "$(join_lines "${C_TO[@]+"${C_TO[@]}"}")" "$(join_lines "${C_CC[@]+"${C_CC[@]}"}")" \
    "$C_SUBJECT" "$C_BODY" "$C_REPLY_TO" "$C_ALL"
}

main() {
  local cmd="${1:-}"
  case "$cmd" in
    "" | -h | --help | help) usage; exit 0 ;;
  esac
  shift
  apple_require_macos
  case "$cmd" in
    accounts) cmd_accounts "$@" ;;
    list) cmd_list "$@" ;;
    search) cmd_search "$@" ;;
    read) cmd_read "$@" ;;
    draft) cmd_draft "$@" ;;
    reply) cmd_reply "$@" ;;
    send) cmd_send "$@" ;;
    *) apple_die 2 "apple-mail: unknown command: $cmd (see --help)" ;;
  esac
}

main "$@"
