#!/usr/bin/env python3
"""Run a command that can write only under the given dirs, and read
everything except the given subtrees.

Usage: landlock-exec.py [--rw DIR]... [--deny-read PATH]... [--secret PATH]...
                        [--ro PATH]...
                        -- COMMAND [ARGS...]

Uses Linux Landlock, which needs no user namespaces, so it works in
containers where bubblewrap cannot start. The ruleset handles every
filesystem write right the kernel's Landlock ABI knows, and grants them
only beneath each --rw dir. no_new_privs is set first, as Landlock requires,
and the restriction is inherited by every child process. Exits 70 when
Landlock is unavailable.

Without --deny-read, reads and execution stay unrestricted. With it, the
ruleset handles reading files, listing dirs and executing too, and grants
them everywhere except beneath each --deny-read path. Landlock rules only
ever allow, so "everything except" is built by walking from / down to each
denied path and granting read on every sibling along the way; each dir on
that walk gets a list-only grant (which lets names beneath it be listed,
never file contents read). Entries created in those dirs after launch are
not readable. --ro grants read back to a path inside a denied subtree (the
worktree, a config file); a --ro or --rw path that would cover a denied path
is refused. --secret is a --deny-read that nothing may reopen: a --ro or --rw
path at or beneath it is refused too, whatever passed it in. Symlinks are never granted themselves: Landlock checks the path
a link resolves to.

What Landlock covers: opening a file for writing and creating, removing,
renaming or linking entries, by any route, since it checks in the kernel's
path and file-open hooks (an io_uring openat or unlinkat is refused too).
What it never covers: changes to an inode's attributes, which the kernel
makes without a write-mode open. Below ABI 3 that includes truncate(2).

So a seccomp filter closes every route to attribute changes, everywhere
(the --rw dirs included):
- the syscalls: truncate, the chmod, chown and utime families, and the
  setxattr and removexattr families;
- io_uring, which can submit setxattr and similar operations without
  making those syscalls;
- write-direction inode ioctls that work on a read-only fd: the 'f'
  (FS_IOC_SETFLAGS, FS_IOC_ENABLE_VERITY, ...), 'X' (FS_IOC_FSSETXATTR),
  'v' (FS_IOC_SETVERSION) and btrfs (0x94) families;
- syscalls from any other architecture, so a 32-bit or x32 variant cannot
  slip past it.
It also refuses creating AF_UNIX sockets (socketpair stays allowed):
Landlock below ABI 6 does not scope Unix socket connects, so a process could
otherwise ask a daemon it can reach (the Docker socket) to write for it, for
example by bind-mounting a protected dir into a container.
Data changes that need a writable fd (write, ftruncate, fallocate, the
copy and clone ioctls) are already refused by Landlock outside --rw dirs.
"""
import ctypes
import os
import stat
import struct
import sys

SYS_CREATE_RULESET = 444
SYS_ADD_RULE = 445
SYS_RESTRICT_SELF = 446
CREATE_RULESET_VERSION = 1

EXECUTE = 1 << 0
READ_FILE = 1 << 2
READ_DIR = 1 << 3
RULE_PATH_BENEATH = 1
PR_SET_NO_NEW_PRIVS = 38

WRITE_FILE = 1 << 1
REMOVE_DIR = 1 << 4
REMOVE_FILE = 1 << 5
MAKE_CHAR = 1 << 6
MAKE_DIR = 1 << 7
MAKE_REG = 1 << 8
MAKE_SOCK = 1 << 9
MAKE_FIFO = 1 << 10
MAKE_BLOCK = 1 << 11
MAKE_SYM = 1 << 12
REFER = 1 << 13
TRUNCATE = 1 << 14
# Rights Landlock accepts on a rule for a non-directory.
FILE_RIGHTS = EXECUTE | WRITE_FILE | READ_FILE | TRUNCATE

PR_SET_SECCOMP = 22
SECCOMP_MODE_FILTER = 2
SECCOMP_RET_ALLOW = 0x7FFF0000
SECCOMP_RET_ERRNO_EPERM = 0x00050000 | 1
X32_SYSCALL_BIT = 0x40000000
IO_URING = [425, 426, 427]  # io_uring_setup, io_uring_enter, io_uring_register
# ioctl type bytes whose write-direction commands change an inode's attributes
INODE_IOCTL_TYPES = [0x66, 0x58, 0x76, 0x94]
IOC_WRITE_BIT = 0x40000000

AF_UNIX = 1

# machine -> (audit arch, ioctl syscall number, socket syscall number,
#             attribute-changing syscalls)
ARCHES = {
    "x86_64": (
        0xC000003E,
        16,
        41,
        IO_URING + [
            76,  # truncate
            90, 91, 268, 452,  # chmod, fchmod, fchmodat, fchmodat2
            92, 93, 94, 260,  # chown, fchown, lchown, fchownat
            132, 235, 261, 280,  # utime, utimes, futimesat, utimensat
            188, 189, 190, 463,  # setxattr, lsetxattr, fsetxattr, setxattrat
            197, 198, 199, 466,  # removexattr, lremovexattr, fremovexattr, removexattrat
        ],
    ),
    "aarch64": (
        0xC00000B7,
        29,
        198,
        IO_URING + [
            45,  # truncate
            52, 53, 452,  # fchmod, fchmodat, fchmodat2
            54, 55,  # fchownat, fchown
            88,  # utimensat
            5, 6, 7, 463,  # setxattr, lsetxattr, fsetxattr, setxattrat
            14, 15, 16, 466,  # removexattr, lremovexattr, fremovexattr, removexattrat
        ],
    ),
}


def bpf(code, jt, jf, k):
    return struct.pack("=HBBI", code, jt, jf, k)


def install_metadata_filter(libc):
    arch = ARCHES.get(os.uname().machine)
    if arch is None:
        fail("no seccomp filter for %s" % os.uname().machine)
    audit_arch, nr_ioctl, nr_socket, denied = arch
    ld_w_abs, jeq_k, jge_k, jset_k, and_k, ret_k = 0x20, 0x15, 0x35, 0x45, 0x54, 0x06
    deny = bpf(ret_k, 0, 0, SECCOMP_RET_ERRNO_EPERM)
    allow = bpf(ret_k, 0, 0, SECCOMP_RET_ALLOW)
    insns = [
        bpf(ld_w_abs, 0, 0, 4),  # seccomp_data.arch
        bpf(jeq_k, 1, 0, audit_arch),
        deny,
        bpf(ld_w_abs, 0, 0, 0),  # seccomp_data.nr
        bpf(jge_k, 0, 1, X32_SYSCALL_BIT),
        deny,
    ]
    for nr in denied:
        insns += [bpf(jeq_k, 0, 1, nr), deny]
    # socket(AF_UNIX, ...): refuse, anything else is allowed.
    insns += [
        bpf(jeq_k, 0, 4, nr_socket),
        bpf(ld_w_abs, 0, 0, 16),  # low 32 bits of seccomp_data.args[0], the domain
        bpf(jeq_k, 0, 1, AF_UNIX),
        deny,
        allow,
    ]
    # ioctl: refuse write-direction commands of the inode-attribute families.
    insns += [
        bpf(jeq_k, 1, 0, nr_ioctl),
        allow,
        bpf(ld_w_abs, 0, 0, 24),  # low 32 bits of seccomp_data.args[1], the command
        bpf(jset_k, 1, 0, IOC_WRITE_BIT),
        allow,
        bpf(and_k, 0, 0, 0xFF00),
    ]
    n = len(INODE_IOCTL_TYPES)
    for i, t in enumerate(INODE_IOCTL_TYPES):
        insns.append(bpf(jeq_k, n - i, 0, t << 8))
    insns += [allow, deny]
    prog = b"".join(insns)
    filt = ctypes.create_string_buffer(prog)
    fprog = struct.pack("=HxxxxxxQ", len(prog) // 8, ctypes.addressof(filt))
    fprog_buf = ctypes.create_string_buffer(fprog)
    if libc.prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, fprog_buf, 0, 0) != 0:
        fail("seccomp filter failed (%s)" % os.strerror(ctypes.get_errno()))


def fail(msg):
    sys.stderr.write("landlock-exec: %s\n" % msg)
    sys.exit(70)


def covers(parent, child):
    """Whether `child` is `parent` or beneath it (both absolute, resolved)."""
    return child == parent or child.startswith(parent.rstrip("/") + "/")


def read_grants(denied):
    """(path, is_dir) pairs that together cover everything outside `denied`,
    plus the list-only dirs on the way down to each denied path."""
    grants = []
    list_only = set()
    for d in denied:
        parts = d.strip("/").split("/")
        for n in range(len(parts)):
            list_only.add("/" + "/".join(parts[:n]))
    for parent in sorted(list_only):
        try:
            names = os.listdir(parent)
        except OSError as e:
            fail("cannot list %s: %s" % (parent, e.strerror))
        for name in names:
            child = os.path.join(parent, name)
            if child in list_only or any(covers(d, child) for d in denied):
                continue
            try:
                st = os.lstat(child)
            except OSError:
                continue
            if stat.S_ISLNK(st.st_mode):
                continue
            grants.append((child, stat.S_ISDIR(st.st_mode)))
    return grants, sorted(list_only)


def add_rule(libc, ruleset, path, access, handled):
    try:
        fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
    except OSError as e:
        return e
    try:
        if not stat.S_ISDIR(os.fstat(fd).st_mode):
            access &= FILE_RIGHTS
        rule = ctypes.create_string_buffer(struct.pack("=Qi", access & handled, fd))
        if libc.syscall(SYS_ADD_RULE, ruleset, RULE_PATH_BENEATH, rule, 0) < 0:
            fail("add_rule %s failed (%s)" % (path, os.strerror(ctypes.get_errno())))
    finally:
        os.close(fd)
    return None


def main(argv):
    rw = []
    deny = []
    secret = []
    ro = []
    flags = {"--rw": rw, "--deny-read": deny, "--secret": secret, "--ro": ro}
    i = 0
    while i < len(argv) and argv[i] != "--":
        if argv[i] in flags and i + 1 < len(argv):
            flags[argv[i]].append(argv[i + 1])
            i += 2
        else:
            fail("unknown argument %r" % argv[i])
    cmd = argv[i + 1 :]
    if not cmd:
        fail("no command given")

    libc = ctypes.CDLL(None, use_errno=True)
    libc.syscall.restype = ctypes.c_long
    abi = libc.syscall(SYS_CREATE_RULESET, None, ctypes.c_size_t(0), CREATE_RULESET_VERSION)
    if abi < 1:
        fail("Landlock is not available (%s)" % os.strerror(ctypes.get_errno()))

    handled = (
        WRITE_FILE | REMOVE_DIR | REMOVE_FILE | MAKE_CHAR | MAKE_DIR | MAKE_REG
        | MAKE_SOCK | MAKE_FIFO | MAKE_BLOCK | MAKE_SYM
    )
    if abi >= 2:
        handled |= REFER
    if abi >= 3:
        handled |= TRUNCATE
    write_rights = handled
    read_rights = EXECUTE | READ_FILE | READ_DIR

    denied = []
    secrets = []
    for d, is_secret in [(d, False) for d in deny] + [(d, True) for d in secret]:
        if not os.path.isabs(d):
            fail("--deny-read and --secret need an absolute path: %r" % d)
        if not os.path.lexists(d):
            continue
        real = os.path.realpath(d)
        if real == "/":
            fail("refusing to deny reading /")
        denied.append(real)
        if is_secret:
            secrets.append(real)
    # Walk down only to the outermost denied paths: walking to one beneath
    # another would grant its siblings inside the outer one. Grants are
    # still checked against every denied path, nested ones included, so a
    # --ro inside an outer denial cannot cover an inner one.
    outer = [d for d in set(denied) if not any(o != d and covers(o, d) for o in denied)]
    if denied:
        handled |= read_rights
    for p in rw + ro:
        real = os.path.realpath(p)
        for d in denied:
            if covers(real, d):
                fail("%s would expose the denied path %s" % (p, d))
        for d in secrets:
            if covers(d, real):
                fail("%s is inside the secret path %s" % (p, d))

    attr = ctypes.create_string_buffer(struct.pack("=Q", handled))
    ruleset = libc.syscall(SYS_CREATE_RULESET, attr, ctypes.c_size_t(8), 0)
    if ruleset < 0:
        fail("create_ruleset failed (%s)" % os.strerror(ctypes.get_errno()))

    for d in rw:
        err = add_rule(libc, ruleset, d, write_rights | read_rights, handled)
        if err:
            fail("cannot open %s: %s" % (d, err.strerror))
    if denied:
        grants, list_only = read_grants(outer)
        for path, _is_dir in grants:
            add_rule(libc, ruleset, path, read_rights, handled)  # gone since: skip
        for path in list_only:
            add_rule(libc, ruleset, path, READ_DIR, handled)
        for p in ro:
            add_rule(libc, ruleset, p, read_rights, handled)  # missing: nothing to grant

    if libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0:
        fail("prctl(no_new_privs) failed (%s)" % os.strerror(ctypes.get_errno()))
    install_metadata_filter(libc)
    if libc.syscall(SYS_RESTRICT_SELF, ruleset, 0) < 0:
        fail("restrict_self failed (%s)" % os.strerror(ctypes.get_errno()))
    os.close(ruleset)

    try:
        os.execvp(cmd[0], cmd)
    except OSError as e:
        fail("cannot run %s: %s" % (cmd[0], e.strerror))


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except SystemExit:
        raise
    except Exception as e:  # never run the command unrestricted
        fail("%s: %s" % (type(e).__name__, e))
