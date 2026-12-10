#!/usr/bin/env python3
"""cc-mount — bind-mount one host directory into the running conductor container.

    sudo python3 cc-mount.py [-r] [--container NAME | --pid PID] [--check] HOST-DIR
    python3 cc-mount.py --record FILE HOST-DIR

Mounts HOST-DIR at /workspaces/<basename> in the running code-conductor
container (found automatically via docker label
com.docker.compose.service=conductor) using the new mount API against the
container's PID: detached open_tree -> setns -> move_mount. stdlib-only.

Requires: Linux >= 5.2, root (CAP_SYS_ADMIN in the owning user namespace) on
the host, Python 3.8+. The mount is invisible to `docker inspect .Mounts` and
does not survive a container restart (removal: the host-side nsenter
one-liner in docker/README.md); `--record FILE` (what `make … mount PERSIST=1`
runs, as the invoking user) instead adds the same bind to compose file FILE,
applied from the next `make up` — no root, no docker. Exits: 2 bad usage or
an unparseable record file · 3 container/pid not resolved · 4 kernel < 5.2 or
missing privilege · 5 target exists/missing, or a conflicting recorded target;
--check: 0 all pass, 1 failed checks.
"""

import argparse
import ctypes
import errno
import json
import os
import platform
import re
import stat
import subprocess
import sys

# Kernel syscall numbers by platform.machine().
ARCH_SYSCALLS = {
    "x86_64": {"setns": 308, "open_tree": 428, "move_mount": 429},
    "aarch64": {"setns": 268, "open_tree": 428, "move_mount": 429},
    "riscv64": {"setns": 268, "open_tree": 428, "move_mount": 429},
}

# linux/mount.h, linux/fcntl.h, linux/sched.h
OPEN_TREE_CLONE = 1
OPEN_TREE_CLOEXEC = 0x80000
AT_RECURSIVE = 0x8000
AT_FDCWD = -100
CLONE_NEWNS = 0x00020000
MOVE_MOUNT_F_EMPTY_PATH = 0x00000004
MOVE_MOUNT_T_SYMLINKS = 0x00000010

RESERVED_NAMES = ("projects", "code-conductor")
EX_USAGE, EX_RESOLVE, EX_MOUNT, EX_TARGET = 2, 3, 4, 5
_RD_CLOEXEC = os.O_RDONLY | os.O_CLOEXEC
_PTRACE_HINT = ("; reading another process's %s requires PTRACE_MODE_READ on it"
                " (run with sudo)")

NUMBERS = ARCH_SYSCALLS.get(platform.machine())
_PLATFORM_FAIL = "unsupported platform %s/%s (need linux on %s)" % (
    sys.platform, platform.machine(), ", ".join(sorted(ARCH_SYSCALLS)))
_TRAMPOLINE = None


def fail(code, msg):
    print("cc-mount: %s" % msg, file=sys.stderr)
    sys.exit(code)


def _trampoline():
    """libc's syscall(2): the named wrappers need glibc >= 2.36; this works everywhere."""
    global _TRAMPOLINE
    if _TRAMPOLINE is None:
        try:
            libc = ctypes.CDLL(None, use_errno=True)
        except OSError as exc:
            fail(EX_USAGE, "cannot load libc: %s" % exc)
        libc.syscall.restype = ctypes.c_long
        _TRAMPOLINE = libc.syscall
    return _TRAMPOLINE


def ns_syscall(op, *args):
    ctypes.set_errno(0)
    ret = _trampoline()(NUMBERS[op], *args)
    if ret == -1:
        code = ctypes.get_errno()
        name = errno.errorcode.get(code, str(code))
        detail = "%s failed with %s (%s)" % (op, name, os.strerror(code))
        if code == errno.ENOSYS:
            fail(EX_MOUNT, detail + "; kernel must be >= 5.2 (open_tree/move_mount missing)")
        if code == errno.EPERM:
            fail(EX_MOUNT, detail + "; run on the host with sudo (CAP_SYS_ADMIN in the"
                 " user namespace owning the target mount namespace)")
        if op == "move_mount" and code == errno.ENOENT:
            fail(EX_TARGET, detail + "; target directory missing in the container's mount namespace")
        if op == "move_mount" and code == errno.ENOTDIR:
            fail(EX_TARGET, detail + "; target is not a directory")
        fail(EX_MOUNT, detail)
    return ret


def _docker(argv):
    try:
        return subprocess.run(["docker"] + argv, capture_output=True, text=True, timeout=30)
    except (FileNotFoundError, PermissionError, OSError) as exc:
        fail(EX_RESOLVE, "docker CLI unusable: %s; pass --pid as an escape hatch" % exc)
    except subprocess.TimeoutExpired:
        fail(EX_RESOLVE, "docker CLI timed out; pass --pid as an escape hatch")


def _compose_project():
    """Default compose project name is code-conductor; COMPOSE_PROJECT_NAME in
    docker/.env overrides it (compose's own precedence, not this script's)."""
    try:
        with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".env"),
                  encoding="utf-8") as fh:
            for line in fh:
                if line.startswith("COMPOSE_PROJECT_NAME="):
                    return line.split("=", 1)[1].strip().strip('"') or "code-conductor"
    except OSError:
        pass
    return "code-conductor"


def inspect_container(name):
    proc = _docker(["inspect", "--format",
                    "{{.State.Pid}} {{.State.Status}} {{.Config.User}}", name])
    if proc.returncode != 0:
        fail(EX_RESOLVE, "docker inspect %s failed (exit %d): %s"
             % (name, proc.returncode, proc.stderr.strip()))
    fields = proc.stdout.strip().split()
    try:
        pid = int(fields[0])
    except (IndexError, ValueError):
        fail(EX_RESOLVE, "could not parse docker inspect output %r for %s"
             % (proc.stdout.strip(), name))
    status = fields[1] if len(fields) > 1 else "?"
    if pid == 0 or status != "running":
        fail(EX_RESOLVE, "container %s is %s, not running" % (name, status))
    return pid, (fields[2] if len(fields) > 2 else "")


def auto_resolve():
    proc = _docker(["ps",
                    "--filter", "label=com.docker.compose.service=conductor",
                    "--filter", "status=running",
                    "--format", '{{.ID}} {{.Names}} {{.Label "com.docker.compose.project"}} {{.Image}}'])
    if proc.returncode != 0:
        fail(EX_RESOLVE, "docker ps failed (exit %d): %s; pass --pid as an escape hatch"
             % (proc.returncode, proc.stderr.strip()))
    candidates = []
    for line in proc.stdout.strip().splitlines():
        fields = line.split()
        if len(fields) >= 2:
            candidates.append({"name": fields[1],
                               "project": fields[2] if len(fields) > 2 else "",
                               "image": fields[3] if len(fields) > 3 else ""})
    if not candidates:
        fail(EX_RESOLVE, "no running conductor container (service label `conductor`);"
             " run `make up` first, or pass --container/--pid")
    if len(candidates) > 1:
        project = _compose_project()
        narrowed = [c for c in candidates
                    if c["project"] == project or c["image"] == "code-conductor:local"]
        if len(narrowed) != 1:
            fail(EX_RESOLVE, "multiple running conductor containers: %s; pass --container"
                 % ", ".join(c["name"] for c in candidates))
        candidates = narrowed
    return candidates[0]["name"]


def resolve(args):
    """(pid, .Config.User, display label) from --pid / --container / auto-resolution."""
    if args.pid is not None:
        return args.pid, "", "pid %d" % args.pid
    if args.container is not None:
        pid, user = inspect_container(args.container)
        return pid, user, args.container
    name = auto_resolve()
    pid, user = inspect_container(name)
    return pid, user, name


def validate_host_dir(host_dir):
    if not os.path.isabs(host_dir):
        fail(EX_USAGE, "host dir must be absolute: %r" % host_dir)
    try:
        st = os.stat(host_dir)
    except OSError as exc:
        fail(EX_USAGE, "host dir %s is not accessible: %s" % (host_dir, exc))
    if not stat.S_ISDIR(st.st_mode):
        fail(EX_USAGE, "host path %s is not a directory" % host_dir)


def target_name(host_dir):
    name = os.path.basename(host_dir.rstrip("/"))
    if name in ("", ".", ".."):
        fail(EX_USAGE, "cannot derive a target name from %r" % host_dir)
    if name in RESERVED_NAMES:
        fail(EX_USAGE, "target name %r is reserved (/workspaces/projects and"
             " /workspaces/code-conductor are the deployment's own mounts)" % name)
    return name


def create_target(pid, name, user):
    """mkdir + chown the mount point inside the container, pre-setns; EEXIST doubles
    as the collision guard (exit 5, no auto-suffix)."""
    path = "/proc/%d/root/workspaces/%s" % (pid, name)
    # A gone-away pid would otherwise surface as mkdir ENOENT below — target
    # state (exit 5) instead of the bad/exited-pid semantics (exit 3).
    try:
        os.stat("/proc/%d/root" % pid)
    except OSError as exc:
        if exc.errno in (errno.ENOENT, errno.ESRCH):
            fail(EX_RESOLVE, "pid %d: no such process (bad or exited pid)" % pid)
        hint = _PTRACE_HINT % "root" if exc.errno in (errno.EACCES, errno.EPERM) else ""
        fail(EX_RESOLVE, "cannot access pid %d's root: %s%s" % (pid, exc, hint))
    try:
        os.mkdir(path, 0o755)
    except FileExistsError:
        fail(EX_TARGET, "/workspaces/%s already exists in the container; rename or"
             " symlink the host dir to a fresh name instead" % name)
    except OSError as exc:
        fail(EX_TARGET, "cannot create /workspaces/%s in the container: %s" % (name, exc))
    # Cosmetic for the mounted tree (the visible inode is the host dir's);
    # fixes the leftover-empty-dir case. .Config.User is "uid[:gid]"; container
    # /workspaces is root-owned, so projects' owner is the fallback.
    if user:
        parts = user.split(":")
        try:
            uid = int(parts[0])
            gid = int(parts[1]) if len(parts) > 1 else uid
            os.chown(path, uid, gid)
        except (OSError, ValueError) as exc:
            print("cc-mount: warning: chown %s to %r failed: %s" % (path, user, exc),
                  file=sys.stderr)
    else:
        try:
            st = os.stat("/proc/%d/root/workspaces/projects" % pid)
            os.chown(path, st.st_uid, st.st_gid)
        except OSError:
            pass
    return path


def undo_target(path):
    """Remove the created mount point so a failed attempt can't poison retries
    via the EEXIST guard; rmdir only succeeds while it is empty."""
    try:
        os.rmdir(path)
    except OSError:
        pass


def mount_into(pid, host_dir, target, recursive):
    target_fd = own_fd = fd_mnt = None
    switched = False
    try:
        try:
            target_fd = os.open("/proc/%d/ns/mnt" % pid, _RD_CLOEXEC)
            own_fd = os.open("/proc/self/ns/mnt", _RD_CLOEXEC)
        except OSError as exc:
            if exc.errno in (errno.ENOENT, errno.ESRCH):
                fail(EX_RESOLVE, "pid %d: no such process (bad or exited pid)" % pid)
            hint = (_PTRACE_HINT % "namespace fd"
                    if exc.errno in (errno.EACCES, errno.EPERM) else "")
            fail(EX_RESOLVE, "cannot open pid %d's mount namespace: %s%s" % (pid, exc, hint))
        st_t, st_o = os.fstat(target_fd), os.fstat(own_fd)
        flags = OPEN_TREE_CLONE | OPEN_TREE_CLOEXEC
        if recursive:
            flags |= AT_RECURSIVE
        # The detached mount is created in OUR namespace, before any setns:
        # mount(2) must resolve source and target in the caller's namespace, so
        # setns-then-attach would lose the host fd. A detached mount belongs to
        # no namespace and survives the switch (brauner.io, "Mounting into
        # mount namespaces").
        fd_mnt = ns_syscall("open_tree", AT_FDCWD, os.fsencode(host_dir), flags)
        # setns requires CAP_SYS_ADMIN in the user namespace owning the target
        # mntns, evaluated against our unchanged creds.
        if (st_t.st_dev, st_t.st_ino) != (st_o.st_dev, st_o.st_ino):
            ns_syscall("setns", target_fd, CLONE_NEWNS)
            switched = True
        ns_syscall("move_mount", fd_mnt, b"", AT_FDCWD, os.fsencode(target),
                   MOVE_MOUNT_F_EMPTY_PATH | MOVE_MOUNT_T_SYMLINKS)
    except SystemExit:
        # In the container's mount namespace /proc is the container's procfs,
        # scoped to its pid namespace, so /proc/<host-pid> is gone and main's
        # undo would silently fail — switch back while own_fd is open.
        if switched:
            try:
                ns_syscall("setns", own_fd, CLONE_NEWNS)
            except SystemExit:
                pass
        raise
    finally:
        for fd in (fd_mnt, target_fd, own_fd):
            if fd is not None:
                os.close(fd)


def run_check(args):
    failures = []

    def line(label, state, detail=""):
        print("  %-10s %-4s %s" % (label, state, detail))
        if state == "FAIL":
            failures.append(label)

    if sys.platform != "linux" or NUMBERS is None:
        line("platform", "FAIL", _PLATFORM_FAIL)
    else:
        line("platform", "ok", "linux %s" % platform.machine())

    name = None
    try:
        validate_host_dir(args.host_dir)
        name = target_name(args.host_dir)
        line("host-dir", "ok", "%s -> /workspaces/%s" % (args.host_dir, name))
    except SystemExit:
        line("host-dir", "FAIL", "see the cc-mount: line above")

    if NUMBERS is not None and name is not None:
        ctypes.set_errno(0)
        ret = _trampoline()(NUMBERS["open_tree"], AT_FDCWD,
                            os.fsencode(args.host_dir), OPEN_TREE_CLONE | OPEN_TREE_CLOEXEC)
        if ret >= 0:
            os.close(ret)
            line("kernel", "ok", "open_tree works (kernel >= 5.2)")
        else:
            code = ctypes.get_errno()
            if code == errno.ENOSYS:
                line("kernel", "FAIL", "open_tree missing: kernel < 5.2")
            elif code == errno.EPERM:
                line("kernel", "ok", "open_tree present; mounting needs sudo/CAP_SYS_ADMIN")
            else:
                line("kernel", "FAIL", "open_tree: %s" % os.strerror(code))
    else:
        line("kernel", "SKIP", "needs a supported platform and a valid host dir")

    pid = None
    try:
        pid, user, label = resolve(args)
        line("docker", "ok", "%s (pid %d, running)" % (label, pid))
    except SystemExit:
        line("docker", "FAIL", "see the cc-mount: line above")

    if pid is not None and name is not None:
        base = "/proc/%d/root/workspaces" % pid
        try:
            st = os.stat(base)
            if not stat.S_ISDIR(st.st_mode):
                line("target", "FAIL", "%s is not a directory in the container" % base)
            elif os.path.lexists("%s/%s" % (base, name)):
                line("target", "FAIL", "/workspaces/%s already exists in the container" % name)
            else:
                line("target", "ok", "/workspaces/%s free" % name)
        except OSError as exc:
            if exc.errno in (errno.EACCES, errno.EPERM):
                line("target", "SKIP", "cannot read the container fs unprivileged: %s" % exc)
            else:
                line("target", "FAIL", str(exc))
    else:
        line("target", "SKIP", "needs a resolved container and a valid host dir")

    if failures:
        print("cc-mount: check FAILED: %s" % ", ".join(failures), file=sys.stderr)
        return 1
    print("cc-mount: check passed")
    return 0


# ── --record: the bind persisted in a compose override file ──────────────
# A line-oriented edit of one block, `services: conductor: volumes:`, so the
# script stays stdlib-only (no YAML library). Anything it cannot locate or
# parse is refused with the file untouched.
_SERVICES_RE = re.compile(r"^services:\s*(#.*)?$")
_CONDUCTOR_RE = re.compile(r"^(\s+)conductor:\s*(#.*)?$")
_VOLUMES_RE = re.compile(r"^(\s+)volumes:\s*(#.*)?$")
_LONG_TARGET_RE = re.compile(r"^\s*(?:-\s+)?target:\s*(.*)$")
_MAPPING_KEY_RE = re.compile(r"^[A-Za-z_][\w-]*:(\s|$)")
_RECORD_HEADER = (
    "# Host-local persistent binds for the conductor service (written by"
    " `make PROJECT=... mount PERSIST=1`).\n"
    "# Chained by the Makefile when present; never committed; see"
    " compose.mounts.example.yaml.\n"
)


def _indent(line):
    return len(line) - len(line.lstrip(" \t"))


def _inert(line):
    """Blank or comment-only: never ends a block, never an insertion anchor."""
    stripped = line.strip()
    return stripped == "" or stripped.startswith("#")


def _scalar(text, path, lineno):
    """The value of one YAML scalar at the start of `text`: double-quoted (a
    JSON string is one), single-quoted ('' is a quote), or plain up to ` #`."""
    text = text.strip()
    if text.startswith('"'):
        try:
            value, _ = json.JSONDecoder().raw_decode(text)
        except ValueError:
            fail(EX_USAGE, "%s line %d: cannot parse the double-quoted value %r"
                 % (path, lineno, text))
        return value
    if text.startswith("'"):
        out, i = [], 1
        while i < len(text):
            if text[i] == "'":
                if text[i + 1:i + 2] == "'":
                    out.append("'")
                    i += 2
                    continue
                return "".join(out)
            out.append(text[i])
            i += 1
        fail(EX_USAGE, "%s line %d: unterminated single-quoted value %r" % (path, lineno, text))
    return re.sub(r"\s+#.*$", "", text).strip()


def record_bind(path, text, src, target):
    """`text` (compose file FILE's content) with "<src>:<target>" appended to
    services.conductor.volumes, or None when that exact bind is already there.
    Refuses (EX_USAGE) a file with no locatable block and (EX_TARGET) a target
    already bound in any other form."""
    lines = text.split("\n")
    where = "%s: cannot find a services: conductor: volumes: block" % path
    hand = '; add `- "%s:%s"` under it by hand' % (src, target)
    services = next((i for i, l in enumerate(lines) if _SERVICES_RE.match(l)), None)
    if services is None:
        fail(EX_USAGE, where + hand)
    conductor = None
    for i in range(services + 1, len(lines)):
        if not _inert(lines[i]) and _indent(lines[i]) == 0:
            break
        m = _CONDUCTOR_RE.match(lines[i])
        if m:
            conductor, c_ind = i, len(m.group(1))
            break
    if conductor is None:
        fail(EX_USAGE, where + hand)
    volumes = None
    for i in range(conductor + 1, len(lines)):
        if not _inert(lines[i]) and _indent(lines[i]) <= c_ind:
            break
        m = _VOLUMES_RE.match(lines[i])
        if m and len(m.group(1)) > c_ind:
            volumes, v_ind = i, len(m.group(1))
            break
    if volumes is None:
        fail(EX_USAGE, where + hand)

    # The block: blank/comment lines, lines deeper than `volumes:`, and `- `
    # items at its own indent (YAML allows a sequence there).
    end, last, item_ind = volumes + 1, volumes, None
    while end < len(lines):
        line = lines[end]
        ind, stripped = _indent(line), line.strip()
        is_item = stripped == "-" or stripped.startswith("- ")
        if not (_inert(line) or ind > v_ind or (ind == v_ind and is_item)):
            break
        if not _inert(line):
            last = end
            if is_item and item_ind is None:
                item_ind = ind
        end += 1
    if item_ind is None:
        item_ind = v_ind + 2

    for i in range(volumes + 1, end):
        line = lines[i]
        if _inert(line):
            continue
        m = _LONG_TARGET_RE.match(line)
        if m:
            if _scalar(m.group(1), path, i + 1).rstrip("/") == target:
                fail(EX_TARGET, "%s already has a long-syntax entry for %s; edit that"
                     " file by hand" % (path, target))
            continue
        stripped = line.strip()
        if _indent(line) != item_ind or not stripped.startswith("-"):
            continue
        value = stripped[1:].strip()
        if value == "" or _MAPPING_KEY_RE.match(value):
            continue
        parts = _scalar(value, path, i + 1).replace("$$", "$").split(":")
        have_src, have_dst = (parts[0], parts[1]) if len(parts) > 1 else (None, parts[0])
        if have_dst.rstrip("/") != target:
            continue
        if have_src is not None and have_src.rstrip("/") == src:
            return None
        fail(EX_TARGET, "%s already binds %s from %s; edit that file by hand"
             % (path, target, have_src if have_src is not None else "an anonymous volume"))

    item = " " * item_ind + "- " + json.dumps((src + ":" + target).replace("$", "$$"))
    return "\n".join(lines[:last + 1] + [item] + lines[last + 1:])


def new_file_owner(euid, environ):
    """(uid, gid) a newly created record file is handed to: the sudo caller's,
    when running as root under sudo; None otherwise (it stays the writer's)."""
    if euid != 0 or not environ.get("SUDO_UID"):
        return None
    try:
        uid = int(environ["SUDO_UID"])
        gid = int(environ.get("SUDO_GID") or -1)
    except ValueError:
        return None
    return uid, gid


def run_record(args):
    validate_host_dir(args.host_dir)
    target = "/workspaces/" + target_name(args.host_dir)
    src = args.host_dir.rstrip("/")
    if ":" in src or "\n" in src:
        fail(EX_USAGE, "host dir %r contains ':' or a newline, which compose's short"
             " syntax cannot carry; add a long-syntax entry to %s by hand"
             % (args.host_dir, args.record))
    path = args.record
    try:
        # Rewritten in place, never replaced: the inode, owner, mode and any
        # symlink stay as they are, whoever runs this.
        fh = open(path, "r+", encoding="utf-8", newline="")
    except FileNotFoundError:
        body = record_bind(path, _RECORD_HEADER + "services:\n  conductor:\n    volumes:\n",
                           src, target)
        try:
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
        except OSError as exc:
            fail(EX_USAGE, "cannot create %s: %s" % (path, exc))
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as out:
            owner = new_file_owner(os.geteuid(), os.environ)
            if owner is not None:
                os.fchown(out.fileno(), *owner)
            out.write(body)
    except OSError as exc:
        fail(EX_USAGE, "cannot open %s: %s" % (path, exc))
    else:
        with fh:
            body = record_bind(path, fh.read(), src, target)
            if body is None:
                print("cc-mount: %s already binds %s at %s" % (path, src, target))
                return 0
            fh.seek(0)
            fh.write(body)
            fh.truncate()
    print("cc-mount: recorded %s:%s in %s — applied from the next `make up`"
          % (src, target, path))
    return 0


def parse_args(argv):
    parser = argparse.ArgumentParser(
        prog="cc-mount",
        description="Bind-mount a host directory into the running code-conductor"
        " container (see docker/README.md).",
    )
    parser.add_argument("-r", "--recursive", action="store_true",
                        help="include submounts under HOST-DIR (rbind; default excludes them)")
    parser.add_argument("--container", metavar="NAME",
                        help="container name/ID instead of auto-resolution (passed to docker verbatim)")
    parser.add_argument("--pid", type=int, metavar="PID",
                        help="target PID directly; skips docker entirely")
    parser.add_argument("--check", action="store_true",
                        help="report the environment (platform, kernel, docker, host dir,"
                        " target) without mounting")
    parser.add_argument("--record", metavar="FILE",
                        help="record HOST-DIR's bind in compose file FILE instead of"
                        " mounting; no root needed")
    parser.add_argument("host_dir", metavar="HOST-DIR",
                        help="host directory to mount (lands at /workspaces/<basename>)")
    args = parser.parse_args(argv)
    if args.container is not None and args.pid is not None:
        parser.error("--container and --pid are mutually exclusive")
    if args.pid is not None and args.pid <= 0:
        parser.error("--pid must be a positive PID (got %d)" % args.pid)
    if args.record is not None and args.check:
        parser.error("--record and --check are mutually exclusive")
    return args


def main(argv=None):
    args = parse_args(argv)
    if args.record is not None:
        return run_record(args)
    if args.check:
        return run_check(args)
    if sys.platform != "linux" or NUMBERS is None:
        fail(EX_USAGE, _PLATFORM_FAIL)

    validate_host_dir(args.host_dir)
    name = target_name(args.host_dir)
    target = "/workspaces/" + name
    pid, user, label = resolve(args)
    created = create_target(pid, name, user)
    try:
        mount_into(pid, args.host_dir, target, args.recursive)
    except SystemExit:
        undo_target(created)
        raise
    print("cc-mount: %s mounted at %s in %s (container pid %d)"
          % (args.host_dir, target, label, pid))
    print("cc-mount: not visible to `docker inspect .Mounts`; gone on container restart"
          " (record it with `make PROJECT=... mount PERSIST=1`)")
    return 0


if __name__ == "__main__":
    sys.exit(main())