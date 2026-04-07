const std = @import("std");
const pty = @import("pty.zig");

// N-API types and functions
const c = @cImport({
    @cInclude("node_api.h");
});

const napi_env = c.napi_env;
const napi_value = c.napi_value;
const napi_callback_info = c.napi_callback_info;
const allocator = std.heap.c_allocator;

const StringError = error{
    Invalid,
    TooLong,
    OutOfMemory,
};

const ArrayError = error{
    Invalid,
    TooMany,
    TooLong,
    OutOfMemory,
};

const MAX_FILE_LEN = 4096;
const MAX_CWD_LEN = 4096;
const MAX_ARG_COUNT = 255;
const MAX_ARG_LEN = 4096;
const MAX_ENV_COUNT = 1023;
const MAX_ENV_LEN = 8192;

// ── Helpers ──

fn napiThrow(env: napi_env, msg: [*:0]const u8) napi_value {
    _ = c.napi_throw_error(env, null, msg);
    return null;
}

fn getArgv(env: napi_env, info: napi_callback_info, comptime count: usize) ?[count]napi_value {
    var args: [count]napi_value = undefined;
    var argc: usize = count;
    if (c.napi_get_cb_info(env, info, &argc, &args, null, null) != c.napi_ok) return null;
    if (argc < count) return null;
    return args;
}

fn getInt32(env: napi_env, val: napi_value) ?i32 {
    var result: i32 = 0;
    if (c.napi_get_value_int32(env, val, &result) != c.napi_ok) return null;
    return result;
}

fn getUint32(env: napi_env, val: napi_value) ?u32 {
    var result: u32 = 0;
    if (c.napi_get_value_uint32(env, val, &result) != c.napi_ok) return null;
    return result;
}

fn getString(env: napi_env, val: napi_value, buf: []u8) ?[]u8 {
    var len: usize = 0;
    if (c.napi_get_value_string_utf8(env, val, buf.ptr, buf.len, &len) != c.napi_ok) return null;
    return buf[0..len];
}

fn createInt32(env: napi_env, val: i32) napi_value {
    var result: napi_value = undefined;
    _ = c.napi_create_int32(env, val, &result);
    return result;
}

fn createBool(env: napi_env, val: bool) napi_value {
    var result: napi_value = undefined;
    _ = c.napi_get_boolean(env, val, &result);
    return result;
}

fn getStringAlloc(alloc: std.mem.Allocator, env: napi_env, val: napi_value, max_len: usize) StringError![:0]u8 {
    var len: usize = 0;
    if (c.napi_get_value_string_utf8(env, val, null, 0, &len) != c.napi_ok) return error.Invalid;
    if (len > max_len) return error.TooLong;

    const buf = try alloc.alloc(u8, len + 1);
    var actual_len: usize = 0;
    if (c.napi_get_value_string_utf8(env, val, buf.ptr, buf.len, &actual_len) != c.napi_ok) {
        return error.Invalid;
    }

    buf[actual_len] = 0;
    return buf[0..actual_len :0];
}

fn getNullableStringAlloc(alloc: std.mem.Allocator, env: napi_env, val: napi_value, max_len: usize) StringError!?[:0]u8 {
    var value_type: c.napi_valuetype = undefined;
    if (c.napi_typeof(env, val, &value_type) != c.napi_ok) return error.Invalid;
    if (value_type == c.napi_null or value_type == c.napi_undefined) return null;
    if (value_type != c.napi_string) return error.Invalid;
    return try getStringAlloc(alloc, env, val, max_len);
}

fn getStringArrayAlloc(
    alloc: std.mem.Allocator,
    env: napi_env,
    val: napi_value,
    max_count: usize,
    max_entry_len: usize,
) ArrayError![]?[*:0]u8 {
    var count: u32 = 0;
    if (c.napi_get_array_length(env, val, &count) != c.napi_ok) return error.Invalid;
    if (count > max_count) return error.TooMany;

    const items = try alloc.alloc(?[*:0]u8, count + 1);
    for (0..count) |i| {
        var elem: napi_value = undefined;
        if (c.napi_get_element(env, val, @intCast(i), &elem) != c.napi_ok) return error.Invalid;
        const text = getStringAlloc(alloc, env, elem, max_entry_len) catch |err| switch (err) {
            error.Invalid => return error.Invalid,
            error.TooLong => return error.TooLong,
            error.OutOfMemory => return error.OutOfMemory,
        };
        items[i] = text.ptr;
    }
    items[count] = null;
    return items;
}

// ── Exported Functions ──

/// spawn(file: string, argv: string[], envp: string[], cwd: string|null, cols: number, rows: number)
/// Returns: { master_fd: number, pid: number }
fn napiSpawn(env: napi_env, info: napi_callback_info) callconv(.c) napi_value {
    const args = getArgv(env, info, 6) orelse return napiThrow(env, "spawn requires 6 arguments");
    var arena = std.heap.ArenaAllocator.init(allocator);
    defer arena.deinit();
    const arena_alloc = arena.allocator();

    const file_z = getStringAlloc(arena_alloc, env, args[0], MAX_FILE_LEN) catch |err| switch (err) {
        error.Invalid => return napiThrow(env, "invalid file"),
        error.TooLong => return napiThrow(env, "file path is too long"),
        error.OutOfMemory => return napiThrow(env, "out of memory"),
    };

    const argv_buf = getStringArrayAlloc(arena_alloc, env, args[1], MAX_ARG_COUNT, MAX_ARG_LEN) catch |err| switch (err) {
        error.Invalid => return napiThrow(env, "invalid argv"),
        error.TooMany => return napiThrow(env, "too many argv entries"),
        error.TooLong => return napiThrow(env, "argv entry is too long"),
        error.OutOfMemory => return napiThrow(env, "out of memory"),
    };

    const envp_buf = getStringArrayAlloc(arena_alloc, env, args[2], MAX_ENV_COUNT, MAX_ENV_LEN) catch |err| switch (err) {
        error.Invalid => return napiThrow(env, "invalid envp"),
        error.TooMany => return napiThrow(env, "too many envp entries"),
        error.TooLong => return napiThrow(env, "env entry is too long"),
        error.OutOfMemory => return napiThrow(env, "out of memory"),
    };

    const cwd_buf = getNullableStringAlloc(arena_alloc, env, args[3], MAX_CWD_LEN) catch |err| switch (err) {
        error.Invalid => return napiThrow(env, "invalid cwd"),
        error.TooLong => return napiThrow(env, "cwd is too long"),
        error.OutOfMemory => return napiThrow(env, "out of memory"),
    };
    const cwd_z: ?[*:0]const u8 = if (cwd_buf) |cwd| cwd.ptr else null;

    const cols: u16 = @intCast(getUint32(env, args[4]) orelse 80);
    const rows: u16 = @intCast(getUint32(env, args[5]) orelse 24);

    const result = pty.forkPty(
        file_z.ptr,
        @ptrCast(argv_buf.ptr),
        @ptrCast(envp_buf.ptr),
        cwd_z,
        cols,
        rows,
    );

    if (result.pid < 0) return napiThrow(env, "forkpty failed");

    // Return { master_fd, pid }
    var obj: napi_value = undefined;
    _ = c.napi_create_object(env, &obj);
    _ = c.napi_set_named_property(env, obj, "master_fd", createInt32(env, result.master_fd));
    _ = c.napi_set_named_property(env, obj, "pid", createInt32(env, result.pid));
    return obj;
}

/// read(fd: number, maxBytes: number) → Buffer | null
fn napiRead(env: napi_env, info: napi_callback_info) callconv(.c) napi_value {
    const args = getArgv(env, info, 2) orelse return napiThrow(env, "read requires 2 arguments");
    const fd = getInt32(env, args[0]) orelse return napiThrow(env, "invalid fd");
    const max_bytes = getUint32(env, args[1]) orelse 65536;

    var buf: [65536]u8 = undefined;
    const len = @min(max_bytes, 65536);
    const n = pty.readPty(fd, &buf, len);

    if (n == -2) {
        return napiThrow(env, "read failed");
    }

    if (n <= 0) {
        var null_val: napi_value = undefined;
        _ = c.napi_get_null(env, &null_val);
        return null_val;
    }

    var result: napi_value = undefined;
    var data: ?*anyopaque = null;
    _ = c.napi_create_buffer_copy(env, @intCast(n), buf[0..@intCast(n)].ptr, &data, &result);
    return result;
}

/// write(fd: number, data: Buffer) → number
fn napiWrite(env: napi_env, info: napi_callback_info) callconv(.c) napi_value {
    const args = getArgv(env, info, 2) orelse return napiThrow(env, "write requires 2 arguments");
    const fd = getInt32(env, args[0]) orelse return napiThrow(env, "invalid fd");

    var data: ?*anyopaque = null;
    var len: usize = 0;
    if (c.napi_get_buffer_info(env, args[1], &data, &len) != c.napi_ok) {
        return napiThrow(env, "invalid buffer");
    }

    if (data == null or len == 0) return createInt32(env, 0);

    const n = pty.writePty(fd, @ptrCast(data.?), len);
    if (n < 0) return napiThrow(env, "write failed");
    return createInt32(env, n);
}

/// resize(fd: number, cols: number, rows: number) → boolean
fn napiResize(env: napi_env, info: napi_callback_info) callconv(.c) napi_value {
    const args = getArgv(env, info, 3) orelse return napiThrow(env, "resize requires 3 arguments");
    const fd = getInt32(env, args[0]) orelse return napiThrow(env, "invalid fd");
    const cols: u16 = @intCast(getUint32(env, args[1]) orelse 80);
    const rows: u16 = @intCast(getUint32(env, args[2]) orelse 24);

    return createBool(env, pty.resizePty(fd, cols, rows));
}

/// kill(pid: number, signal: number) → boolean
fn napiKill(env: napi_env, info: napi_callback_info) callconv(.c) napi_value {
    const args = getArgv(env, info, 2) orelse return napiThrow(env, "kill requires 2 arguments");
    const pid = getInt32(env, args[0]) orelse return napiThrow(env, "invalid pid");
    const sig = getInt32(env, args[1]) orelse return napiThrow(env, "invalid signal");

    return createBool(env, pty.killProcess(pid, sig));
}

/// waitExit(pid: number) → { exited: boolean, exit_code: number, signal_code: number }
fn napiWaitExit(env: napi_env, info: napi_callback_info) callconv(.c) napi_value {
    const args = getArgv(env, info, 1) orelse return napiThrow(env, "waitExit requires 1 argument");
    const pid = getInt32(env, args[0]) orelse return napiThrow(env, "invalid pid");

    const result = pty.waitForExit(pid);

    var obj: napi_value = undefined;
    _ = c.napi_create_object(env, &obj);
    _ = c.napi_set_named_property(env, obj, "exited", createBool(env, result.exited));
    _ = c.napi_set_named_property(env, obj, "exit_code", createInt32(env, result.exit_code));
    _ = c.napi_set_named_property(env, obj, "signal_code", createInt32(env, result.signal_code));
    return obj;
}

/// close(fd: number) → void
fn napiClose(env: napi_env, info: napi_callback_info) callconv(.c) napi_value {
    const args = getArgv(env, info, 1) orelse return napiThrow(env, "close requires 1 argument");
    const fd = getInt32(env, args[0]) orelse return napiThrow(env, "invalid fd");
    pty.closePty(fd);

    var undef: napi_value = undefined;
    _ = c.napi_get_undefined(env, &undef);
    return undef;
}

/// openPty(cols: number, rows: number) → { master_fd: number, slave_fd: number }
fn napiOpenPty(env: napi_env, info: napi_callback_info) callconv(.c) napi_value {
    const args = getArgv(env, info, 2) orelse return napiThrow(env, "openPty requires 2 arguments");
    const cols: u16 = @intCast(getUint32(env, args[0]) orelse 80);
    const rows: u16 = @intCast(getUint32(env, args[1]) orelse 24);

    const pair = pty.openPty(cols, rows);
    if (pair.master_fd < 0) return napiThrow(env, "openpty failed");

    var obj: napi_value = undefined;
    _ = c.napi_create_object(env, &obj);
    _ = c.napi_set_named_property(env, obj, "master_fd", createInt32(env, pair.master_fd));
    _ = c.napi_set_named_property(env, obj, "slave_fd", createInt32(env, pair.slave_fd));
    return obj;
}

/// getProcessName(pid: number) → string | null
fn napiGetProcessName(env: napi_env, info: napi_callback_info) callconv(.c) napi_value {
    const args = getArgv(env, info, 1) orelse return napiThrow(env, "getProcessName requires 1 argument");
    const pid = getInt32(env, args[0]) orelse return napiThrow(env, "invalid pid");

    var buf: [256]u8 = undefined;
    const len = pty.getProcessName(pid, &buf, 256);

    if (len == 0) {
        var null_val: napi_value = undefined;
        _ = c.napi_get_null(env, &null_val);
        return null_val;
    }

    var result: napi_value = undefined;
    _ = c.napi_create_string_utf8(env, buf[0..len].ptr, len, &result);
    return result;
}

// ── Module Registration ──

fn registerFn(env: napi_env, exports: napi_value, name: [*:0]const u8, func: *const fn (napi_env, napi_callback_info) callconv(.c) napi_value) void {
    var fn_val: napi_value = undefined;
    _ = c.napi_create_function(env, name, c.NAPI_AUTO_LENGTH, func, null, &fn_val);
    _ = c.napi_set_named_property(env, exports, name, fn_val);
}

export fn napi_register_module_v1(env: napi_env, exports: napi_value) napi_value {
    registerFn(env, exports, "spawn", napiSpawn);
    registerFn(env, exports, "read", napiRead);
    registerFn(env, exports, "write", napiWrite);
    registerFn(env, exports, "resize", napiResize);
    registerFn(env, exports, "kill", napiKill);
    registerFn(env, exports, "waitExit", napiWaitExit);
    registerFn(env, exports, "close", napiClose);
    registerFn(env, exports, "openPty", napiOpenPty);
    registerFn(env, exports, "getProcessName", napiGetProcessName);
    return exports;
}
