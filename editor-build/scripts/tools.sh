# shellcheck shell=bash
# Tool checks and non-interactive runners shared by fetch.sh, apply.sh and
# package.sh. Source it; it defines functions and changes nothing else.
#
# Every external command that could wait for input runs through eb_bounded:
# standard input from /dev/null and a hard time limit, so a prompt or a loop
# fails in seconds instead of holding a CI runner until the job limit.

eb_die() {
  echo "editor-build: $*" >&2
  exit 1
}

eb_platform() {
  case "$(uname -s 2>/dev/null)" in
    Darwin) echo macos ;;
    MINGW* | MSYS* | CYGWIN*) echo windows ;;
    *) echo linux ;;
  esac
}

# How the workflow (or a developer) provides a tool on this platform.
eb_install_hint() {
  case "$(eb_platform)/$1" in
    macos/quilt) echo 'brew install quilt' ;;
    macos/gpatch | macos/patch) echo 'brew install gpatch' ;;
    macos/gtimeout | macos/timeout) echo 'brew install coreutils' ;;
    linux/quilt) echo 'apt-get install quilt' ;;
    linux/patch) echo 'apt-get install patch' ;;
    linux/timeout) echo 'apt-get install coreutils' ;;
    windows/*) echo "Git for Windows ships $1; use the Git Bash shell" ;;
    *) echo "install $1" ;;
  esac
}

# eb_require <tool>...: fail in one line naming the first missing tool.
eb_require() {
  local tool
  for tool in "$@"; do
    command -v "$tool" >/dev/null 2>&1 ||
      eb_die "$tool is required and is not on PATH ($(eb_platform): $(eb_install_hint "$tool"))"
  done
}

eb_first_line() {
  "$@" </dev/null 2>&1 | head -1
}

# Pick a time limit command: GNU timeout (Linux, Git Bash), gtimeout (macOS
# coreutils), else EB_PERL_TIMEOUT. Both stop the command's whole process
# group, so a child of quilt or git cannot outlive the limit.
eb_select_timeout() {
  local c
  for c in timeout gtimeout; do
    if command -v "$c" >/dev/null 2>&1 && eb_first_line "$c" --version | grep -q 'GNU coreutils'; then
      EB_TIMEOUT_KIND=gnu
      EB_TIMEOUT_BIN="$(command -v "$c")"
      return 0
    fi
  done
  if command -v perl >/dev/null 2>&1; then
    EB_TIMEOUT_KIND=perl
    EB_TIMEOUT_BIN="$(command -v perl)"
    return 0
  fi
  eb_die "a time limit command is required: GNU timeout, gtimeout or perl ($(eb_platform): $(eb_install_hint timeout))"
}

# Perl stand-in for GNU timeout: run the command in its own process group and
# on the limit send TERM to the group, then KILL after a 5s grace. Exits 124
# on the limit, like GNU timeout; otherwise with the command's status.
# shellcheck disable=SC2016
EB_PERL_TIMEOUT='
use POSIX ":sys_wait_h";
my $secs = shift;
my $pid = fork;
die "fork: $!\n" unless defined $pid;
if ($pid == 0) {
  setpgrp(0, 0);
  exec { $ARGV[0] } @ARGV or die "exec $ARGV[0]: $!\n";
}
setpgrp($pid, $pid);
# die inside eval: perl restarts waitpid after a plain signal handler.
my $status;
eval {
  local $SIG{ALRM} = sub { die "limit\n" };
  alarm $secs;
  $status = $? if waitpid($pid, 0) == $pid;
  alarm 0;
};
alarm 0;
if (!defined $status) {
  kill "TERM", -$pid;
  # Grace for the direct child only: a killed grandchild can sit as a zombie
  # until init reaps it, so polling the group would always wait the full 5s.
  my $reaped = 0;
  for (1 .. 50) {
    if (waitpid($pid, WNOHANG) == $pid) { $reaped = 1; last }
    select undef, undef, undef, 0.1;
  }
  kill "KILL", -$pid;
  waitpid($pid, 0) unless $reaped;
  exit 124;
}
exit($status & 127 ? 128 + ($status & 127) : $status >> 8);
'

# eb_bounded <seconds> <label> <command>...: run with stdin from /dev/null and
# a time limit. Returns the command's status; dies if the limit was hit.
eb_bounded() {
  local secs="$1" label="$2" rc=0
  shift 2
  [ -n "${EB_TIMEOUT_KIND:-}" ] || eb_select_timeout
  case "$EB_TIMEOUT_KIND" in
    gnu) "$EB_TIMEOUT_BIN" -k 10 "$secs" "$@" </dev/null || rc=$? ;;
    perl) "$EB_TIMEOUT_BIN" -e "$EB_PERL_TIMEOUT" "$secs" "$@" </dev/null || rc=$? ;;
  esac
  # 124: limit reached and the group stopped. 137: GNU timeout had to KILL.
  case "$rc" in
    124 | 137)
      eb_die "$label did not finish within ${secs}s and was stopped; it was waiting for input or looping (status $rc)"
      ;;
  esac
  return "$rc"
}

# Put GNU patch first on PATH as `patch` and set EB_PATCH. quilt drives patch,
# and BSD patch (macOS /usr/bin/patch) asks questions on a bad hunk where GNU
# patch with --batch fails.
eb_select_gnu_patch() {
  local c p
  for c in gpatch patch; do
    p="$(command -v "$c" 2>/dev/null)" || continue
    if eb_first_line "$p" --version | grep -q '^GNU patch'; then
      EB_PATCH="$p"
      if [ "$c" != patch ]; then
        EB_SHIM_DIR="$(mktemp -d "${TMPDIR:-/tmp}/editor-build-tools.XXXXXX")"
        ln -s "$p" "$EB_SHIM_DIR/patch"
        PATH="$EB_SHIM_DIR:$PATH"
        export PATH
      fi
      return 0
    fi
  done
  local found=none
  if command -v patch >/dev/null 2>&1; then
    found="$(command -v patch) ($(eb_first_line patch --version))"
  fi
  eb_die "GNU patch is required, found $found ($(eb_platform): $(eb_install_hint gpatch))"
}

# Print the tools in use, so a CI log shows at a glance what ran.
eb_report_tool() {
  local name="$1" path
  shift
  path="$(command -v "$name" 2>/dev/null || echo missing)"
  echo "tool: $name = $path ($(eb_first_line "$@" || true))"
}

# List every reject file under <dir> (node_modules skipped), one per line.
eb_rejects() {
  find "$1" -path "$1/node_modules" -prune -o -name '*.rej' -print
}
