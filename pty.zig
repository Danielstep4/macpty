const std = @import("std");
const posix = std.posix;

// macOS-specific imports via C interop
const c = @cImport({
    @cInclude("util.h"); // forkpty, openpty
    @cInclude("sys/ioctl.h"); // ioctl, TIOCSWINSZ
    @cInclude("signal.h"); // kill
    @cInclude("sys/wait.h"); // waitpid
    @cInclude("unistd.h"); // read, write, close
    @cInclude("fcntl.h"); // fcntl, FD_CLOEXEC
    @cInclude("termios.h"); // struct winsize
    @cInclude("libproc.h"); // proc_pidinfo (macOS)
    @cInclude("sys/proc_info.h"); // PROC_PIDTBSDINFO
});

pub const PtyResult = struct {
    master_fd: i32,
    pid: i32,
};

pub const ExitResult = struct {
    exited: bool,
    exit_code: i32,
    signal_code: i32,
};

pub const PtyPair = struct {
    master_fd: i32,
    slave_fd: i32,
};

fn setNonBlocking(fd: i32) void {
    const flags = c.fcntl(fd, c.F_GETFL, @as(c_int, 0));
    if (flags >= 0) {
        _ = c.fcntl(fd, c.F_SETFL, flags | c.O_NONBLOCK);
    }
}

fn setCloseOnExec(fd: i32) void {
    const flags = c.fcntl(fd, c.F_GETFD, @as(c_int, 0));
    if (flags >= 0) {
        _ = c.fcntl(fd, c.F_SETFD, flags | c.FD_CLOEXEC);
    }
}

/// Spawn a child process inside a new PTY.
/// Returns the master fd and child pid.
pub fn forkPty(
    file: [*:0]const u8,
    argv: [*:null]const ?[*:0]const u8,
    envp: [*:null]const ?[*:0]const u8,
    cwd: ?[*:0]const u8,
    cols: u16,
    rows: u16,
) PtyResult {
    var ws: c.struct_winsize = .{
        .ws_col = cols,
        .ws_row = rows,
        .ws_xpixel = 0,
        .ws_ypixel = 0,
    };

    var master_fd: i32 = -1;

    const pid = c.forkpty(&master_fd, null, null, &ws);

    if (pid < 0) {
        // forkpty failed
        return .{ .master_fd = -1, .pid = -1 };
    }

    if (pid == 0) {
        // ── Child process ──
        if (cwd) |dir| {
            _ = c.chdir(dir);
        }
        _ = c.execve(file, @ptrCast(argv), @ptrCast(envp));
        // execve only returns on error
        c._exit(1);
    }

    setNonBlocking(master_fd);
    setCloseOnExec(master_fd);

    return .{ .master_fd = master_fd, .pid = pid };
}

/// Read from the PTY master fd.
/// Returns number of bytes read, 0 for EAGAIN (no data), -1 for error/EOF.
pub fn readPty(fd: i32, buf: [*]u8, len: usize) i32 {
    const n = c.read(fd, buf, len);
    if (n < 0) {
        return switch (posix.errno(n)) {
            .INTR => readPty(fd, buf, len),
            .AGAIN => 0,
            else => -2,
        };
    }
    if (n == 0) {
        return -1; // EOF
    }
    return @intCast(n);
}

/// Write to the PTY master fd.
/// Returns number of bytes written, or -1 on error.
pub fn writePty(fd: i32, buf: [*]const u8, len: usize) i32 {
    const n = c.write(fd, buf, len);
    if (n < 0) {
        return switch (posix.errno(n)) {
            .INTR => writePty(fd, buf, len),
            else => -1,
        };
    }
    return @intCast(n);
}

/// Resize the PTY.
pub fn resizePty(fd: i32, cols: u16, rows: u16) bool {
    var ws: c.struct_winsize = .{
        .ws_col = cols,
        .ws_row = rows,
        .ws_xpixel = 0,
        .ws_ypixel = 0,
    };
    return c.ioctl(fd, c.TIOCSWINSZ, &ws) == 0;
}

/// Send a signal to the child process.
pub fn killProcess(pid: i32, sig: i32) bool {
    return c.kill(pid, sig) == 0;
}

/// Non-blocking wait for child exit.
/// Returns exited=false if still running.
pub fn waitForExit(pid: i32) ExitResult {
    var status: c_int = 0;
    const ret = c.waitpid(pid, &status, c.WNOHANG);

    if (ret <= 0) {
        return .{ .exited = false, .exit_code = -1, .signal_code = 0 };
    }

    if (c.WIFEXITED(status)) {
        return .{
            .exited = true,
            .exit_code = c.WEXITSTATUS(status),
            .signal_code = 0,
        };
    }

    if (c.WIFSIGNALED(status)) {
        return .{
            .exited = true,
            .exit_code = -1,
            .signal_code = c.WTERMSIG(status),
        };
    }

    return .{ .exited = false, .exit_code = -1, .signal_code = 0 };
}

/// Open a PTY pair without spawning a process.
/// Useful when you want to control the child yourself.
pub fn openPty(cols: u16, rows: u16) PtyPair {
    var ws: c.struct_winsize = .{
        .ws_col = cols,
        .ws_row = rows,
        .ws_xpixel = 0,
        .ws_ypixel = 0,
    };

    var master: i32 = -1;
    var slave: i32 = -1;

    if (c.openpty(&master, &slave, null, null, &ws) < 0) {
        return .{ .master_fd = -1, .slave_fd = -1 };
    }

    setNonBlocking(master);
    setCloseOnExec(master);
    setCloseOnExec(slave);

    return .{ .master_fd = master, .slave_fd = slave };
}

/// Get the foreground process name for a PTY (macOS-specific).
/// Uses proc_pidinfo to resolve the process name from the fg pgid.
/// Returns the length of the name written to buf, or 0 on failure.
pub fn getProcessName(pid: i32, buf: [*]u8, buf_len: usize) u32 {
    // Get the foreground process group of the child's session
    var info: c.struct_proc_bsdinfo = undefined;
    const size = c.proc_pidinfo(
        pid,
        c.PROC_PIDTBSDINFO,
        0,
        &info,
        @sizeOf(c.struct_proc_bsdinfo),
    );

    if (size <= 0) return 0;

    // Copy the comm name
    const comm: [*]const u8 = @ptrCast(&info.pbi_comm);
    var len: u32 = 0;
    while (len < 16 and len < buf_len and comm[len] != 0) : (len += 1) {
        buf[len] = comm[len];
    }
    return len;
}

/// Close the master fd.
pub fn closePty(fd: i32) void {
    _ = c.close(fd);
}
