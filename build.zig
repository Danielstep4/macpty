const std = @import("std");

pub fn build(b: *std.Build) void {
    const target = b.standardTargetOptions(.{});
    const optimize = b.standardOptimizeOption(.{});
    const node_include = b.option([]const u8, "node-include", "Path to the Node.js headers") orelse getNodeIncludePath();

    const lib_module = b.createModule(.{
        .root_source_file = b.path("napi.zig"),
        .target = target,
        .optimize = optimize,
        .link_libc = true,
    });

    const lib = b.addLibrary(.{
        .linkage = .dynamic,
        .name = "macpty",
        .root_module = lib_module,
    });

    lib.root_module.linkSystemLibrary("util", .{});
    lib.root_module.addSystemIncludePath(.{ .cwd_relative = node_include });
    lib.linker_allow_shlib_undefined = true;

    const install_node = b.addInstallLibFile(lib.getEmittedBin(), "macpty.node");
    b.getInstallStep().dependOn(&install_node.step);

    const tests = b.addTest(.{
        .root_module = b.createModule(.{
            .root_source_file = b.path("pty.zig"),
            .target = target,
            .optimize = optimize,
            .link_libc = true,
        }),
    });
    tests.linkSystemLibrary("util");

    const run_tests = b.addRunArtifact(tests);
    const test_step = b.step("test", "Run unit tests");
    test_step.dependOn(&run_tests.step);
}

fn getNodeIncludePath() []const u8 {
    return "/opt/homebrew/include/node";
}
