#!/usr/bin/env python3
"""Run a command inside a Landlock filesystem sandbox.

usage: landlock-exec.py [--rw PATH]... [--ro PATH]... -- COMMAND [ARG]...

Landlock is an unprivileged Linux LSM (5.13+): once the ruleset is applied,
the process and everything it execs can only open files beneath the granted
paths, and cannot ptrace or read /proc/<pid>/environ of processes outside the
sandbox. It needs no root, user namespaces or setuid helper, which is why it
works inside the Hub container where bubblewrap does not.

Each path must already be canonical: a grant whose opened file resolves
elsewhere (a symlink planted or swapped after the server checked it) is
refused. Paths that do not exist are skipped.

Landlock before ABI 3 does not cover truncate(2) by path, so on those kernels
a seccomp filter makes it fail with EPERM. Truncating through an open file
descriptor still works, since opening for write is covered. When the kernel lacks Landlock the
command is not run: the caller asked for a sandbox and must not silently get
an unconfined shell.
"""

import ctypes
import os
import platform
import struct
import sys

SYS_CREATE_RULESET = 444
SYS_ADD_RULE = 445
SYS_RESTRICT_SELF = 446
CREATE_RULESET_VERSION = 1 << 0
RULE_PATH_BENEATH = 1
PR_SET_NO_NEW_PRIVS = 38

EXECUTE = 1 << 0
WRITE_FILE = 1 << 1
READ_FILE = 1 << 2
READ_DIR = 1 << 3
REFER = 1 << 13
TRUNCATE = 1 << 14
IOCTL_DEV = 1 << 15

FILE_ONLY = EXECUTE | WRITE_FILE | READ_FILE | TRUNCATE | IOCTL_DEV
READ_ONLY = EXECUTE | READ_FILE | READ_DIR


def handled_for_abi(abi):
    mask = (1 << 13) - 1
    if abi >= 2:
        mask |= REFER
    if abi >= 3:
        mask |= TRUNCATE
    if abi >= 5:
        mask |= IOCTL_DEV
    return mask


PR_SET_SECCOMP = 22
SECCOMP_MODE_FILTER = 2
AUDIT_ARCH_X86_64 = 0xC000003E
AUDIT_ARCH_I386 = 0x40000003
AUDIT_ARCH_AARCH64 = 0xC00000B7
AUDIT_ARCH_ARM = 0x40000028
X32_SYSCALL_BIT = 0x40000000
EPERM = 1
RET_ALLOW = 0x7FFF0000
RET_EPERM = 0x00050000 | EPERM

# truncate / truncate64 by path, per syscall ABI the kernel can enter. A
# 64-bit kernel also accepts calls from its 32-bit compat ABI (i386 on x86_64,
# AArch32 on aarch64), and x86_64 additionally x32 (native numbers plus the
# x32 bit), so each one is listed. Calls from any other ABI are refused
# outright: an ABI this table does not know could reach truncate unchecked.
TRUNCATE_SYSCALLS = {
    AUDIT_ARCH_X86_64: (76,),
    AUDIT_ARCH_I386: (92, 193),
    AUDIT_ARCH_AARCH64: (45,),
    AUDIT_ARCH_ARM: (92, 193),
}


class SockFprog(ctypes.Structure):
    _fields_ = [("len", ctypes.c_ushort), ("filter", ctypes.c_void_p)]


def truncate_filter():
    """BPF program: truncate by path returns EPERM, unknown ABIs get EPERM for
    every syscall, everything else is allowed. Returns (bytes, count)."""
    # Instructions are (code, jt, jf, k); jt/jf may be label names, resolved
    # below to relative offsets so no jump is counted by hand.
    prog = [(0x20, 0, 0, 4)]  # A = arch
    for index, arch in enumerate(TRUNCATE_SYSCALLS):
        prog.append((0x15, 0, "arch%d" % (index + 1), arch))
        prog.append((0x20, 0, 0, 0))  # A = nr
        if arch == AUDIT_ARCH_X86_64:
            prog.append((0x54, 0, 0, 0xFFFFFFFF & ~X32_SYSCALL_BIT))
        for nr in TRUNCATE_SYSCALLS[arch]:
            prog.append((0x15, "deny", 0, nr))
        prog.append((0x05, 0, 0, "allow"))  # ja allow
        prog.append(("label", "arch%d" % (index + 1)))
    prog.append((0x06, 0, 0, RET_EPERM))  # unknown ABI
    prog.append(("label", "allow"))
    prog.append((0x06, 0, 0, RET_ALLOW))
    prog.append(("label", "deny"))
    prog.append((0x06, 0, 0, RET_EPERM))

    labels, code = {}, []
    for ins in prog:
        if ins[0] == "label":
            labels[ins[1]] = len(code)
        else:
            code.append(ins)

    def offset(target, at):
        return labels[target] - at - 1 if isinstance(target, str) else target

    out = []
    for at, (op, jt, jf, k) in enumerate(code):
        if op == 0x05:
            k, jt, jf = offset(k, at), 0, 0
        out.append(struct.pack("=HBBI", op, offset(jt, at), offset(jf, at), k))
    return b"".join(out), len(out)


def block_path_truncate(libc):
    if platform.machine() not in ("x86_64", "aarch64"):
        fail(
            "this kernel's Landlock cannot restrict truncate(2) and no fallback exists for "
            + platform.machine()
            + ". An operator can set AGENT_HUB_TERMINAL_SANDBOX=off to open terminals without the sandbox."
        )
    code, count = truncate_filter()
    buf = ctypes.create_string_buffer(code)
    prog = SockFprog(count, ctypes.cast(buf, ctypes.c_void_p))
    if libc.prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, ctypes.byref(prog), 0, 0) != 0:
        fail("seccomp filter for truncate(2) failed: " + os.strerror(ctypes.get_errno()))


def fail(message):
    sys.stderr.write("\r\n[terminal sandbox] " + message + "\r\n")
    sys.stderr.flush()
    sys.exit(126)


def parse(argv):
    rw, ro = [], []
    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg == "--":
            return rw, ro, argv[i + 1 :]
        if arg in ("--rw", "--ro") and i + 1 < len(argv):
            (rw if arg == "--rw" else ro).append(argv[i + 1])
            i += 2
            continue
        fail("bad argument: " + arg)
    fail("missing -- COMMAND")


def main():
    rw, ro, command = parse(sys.argv[1:])
    if not command:
        fail("missing COMMAND")

    libc = ctypes.CDLL(None, use_errno=True)
    libc.syscall.restype = ctypes.c_long

    abi = libc.syscall(SYS_CREATE_RULESET, None, ctypes.c_size_t(0), ctypes.c_uint32(CREATE_RULESET_VERSION))
    if abi < 1:
        fail(
            "Landlock is not available on this host kernel, so the terminal cannot be confined "
            "to its session folder. An operator can set AGENT_HUB_TERMINAL_SANDBOX=off to open "
            "terminals without the sandbox."
        )
    handled = handled_for_abi(abi)

    attr = ctypes.create_string_buffer(struct.pack("=Q", handled))
    ruleset = libc.syscall(SYS_CREATE_RULESET, attr, ctypes.c_size_t(len(attr.raw)), ctypes.c_uint32(0))
    if ruleset < 0:
        fail("landlock_create_ruleset failed: " + os.strerror(ctypes.get_errno()))

    def grant(path, access):
        try:
            fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
        except OSError:
            return
        try:
            if os.readlink("/proc/self/fd/" + str(fd)) != path:
                fail("refusing grant " + path + ": it resolves to a different file than the server checked")
            if not os.path.isdir(path):
                access &= FILE_ONLY
            access &= handled
            rule = ctypes.create_string_buffer(struct.pack("=Qi", access, fd))
            if libc.syscall(SYS_ADD_RULE, ruleset, ctypes.c_uint32(RULE_PATH_BENEATH), rule, ctypes.c_uint32(0)) < 0:
                fail("landlock_add_rule(" + path + ") failed: " + os.strerror(ctypes.get_errno()))
        finally:
            os.close(fd)

    for path in ro:
        grant(path, READ_ONLY)
    for path in rw:
        grant(path, handled)

    if libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0:
        fail("prctl(NO_NEW_PRIVS) failed: " + os.strerror(ctypes.get_errno()))
    if abi < 3:
        block_path_truncate(libc)
    if libc.syscall(SYS_RESTRICT_SELF, ruleset, ctypes.c_uint32(0)) != 0:
        fail("landlock_restrict_self failed: " + os.strerror(ctypes.get_errno()))
    os.close(ruleset)

    try:
        os.execvp(command[0], command)
    except OSError as err:
        fail("cannot run " + command[0] + ": " + err.strerror)


if __name__ == "__main__":
    main()
