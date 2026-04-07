import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { spawn } from "./dist/index.js";

function collectOutput(pty) {
  let output = "";
  pty.onData((data) => {
    output += typeof data === "string" ? data : data.toString("utf8");
  });
  return () => output;
}

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1;
}

describe("Core PTY behavior", () => {
  it("spawns a shell command and captures output", async () => {
    const pty = spawn("/bin/sh", ["-lc", "printf 'hello from macpty'"]);
    const readOutput = collectOutput(pty);

    const exitCode = await pty.exited;

    assert.equal(exitCode, 0);
    assert.match(readOutput(), /hello from macpty/);
  });

  it("auto-detects the default shell when file is undefined", async () => {
    const pty = spawn(undefined, ["-lc", "printf 'shell works'"]);
    const output = await pty.waitFor("shell works");

    assert.match(output, /shell works/);
    assert.equal(await pty.exited, 0);
  });

  it("sets TERM=xterm-256color by default", async () => {
    const pty = spawn("/bin/sh", ["-lc", "printf \"$TERM\""]);
    const output = await pty.waitFor("xterm-256color");

    assert.match(output, /xterm-256color/);
    assert.equal(await pty.exited, 0);
  });

  it("allows custom TERM via name option", async () => {
    const pty = spawn("/bin/sh", ["-lc", "printf \"$TERM\""], { name: "screen" });
    const output = await pty.waitFor("screen");

    assert.match(output, /screen/);
    assert.equal(await pty.exited, 0);
  });

  it("writes input into the PTY", async () => {
    const pty = spawn("/bin/sh", ["-lc", 'printf "ready>"; read line; printf "got:%s" "$line"']);

    await pty.waitFor("ready>");
    pty.write("typed-through-pty\n");
    const output = await pty.waitFor("got:typed-through-pty");

    assert.match(output, /got:typed-through-pty/);
    assert.equal(await pty.exited, 0);
  });
});

describe("Resize and signals", () => {
  it("resizes and updates the child terminal size", async () => {
    const pty = spawn("/bin/sh", ["-lc", "stty size"], { cols: 80, rows: 24 });
    pty.resize(120, 40);

    const readOutput = collectOutput(pty);
    const exitCode = await pty.exited;

    assert.equal(pty.cols, 120);
    assert.equal(pty.rows, 40);
    assert.equal(exitCode, 0);
    assert.match(readOutput(), /40 120/);
  });

  it("terminates the child with a signal", async () => {
    const pty = spawn("/bin/sh", ["-lc", "sleep 10"]);

    pty.kill("SIGTERM");
    const exitCode = await pty.exited;

    assert.equal(exitCode, -1);
  });
});

describe("waitFor behavior", () => {
  it("resolves when a pattern appears", async () => {
    const pty = spawn("/bin/sh", ["-lc", 'printf "ready>"; read line; printf "done:%s" "$line"']);

    const before = await pty.waitFor("ready>");
    assert.match(before, /ready>/);

    pty.write("hello\n");
    const after = await pty.waitFor("done:hello");

    assert.match(after, /done:hello/);
    assert.equal(await pty.exited, 0);
  });

  it("rejects on timeout", async () => {
    const pty = spawn("/bin/sh", ["-lc", "sleep 1"]);

    await assert.rejects(pty.waitFor("never-appears", { timeout: 50 }), /timed out/);

    pty.kill();
    await pty.exited;
  });

  it("rejects if the process exits before the pattern appears", async () => {
    const pty = spawn("/bin/sh", ["-lc", "printf 'bye'"]);

    await assert.rejects(pty.waitFor("never-appears"), /Process exited before/);
    assert.equal(await pty.exited, 0);
  });
});

describe("Security regressions", () => {
  it("bounds waitFor capture instead of growing without limit", async () => {
    const marker = "__MARKER__";
    const pty = spawn("/bin/sh", [
      "-lc",
      `python3 - <<'PY'
import sys
sys.stdout.write("A" * 200000)
sys.stdout.write("${marker}")
PY`,
    ]);

    const output = await pty.waitFor(marker, { timeout: 5_000 });

    assert.ok(output.length <= 128 * 1024);
    assert.equal(output.endsWith(marker), true);
    assert.equal(await pty.exited, 0);
  });

  it("does not duplicate buffered output when waitFor resolves", async () => {
    const marker = "__ONCE_ONLY__";
    const pty = spawn("/bin/sh", ["-lc", `printf '${marker}'`]);

    const output = await pty.waitFor(marker);

    assert.equal(countOccurrences(output, marker), 1);
    assert.equal(await pty.exited, 0);
  });

  it("rejects oversized file paths instead of truncating them", () => {
    const oversizedPath = `/${"a".repeat(5000)}`;

    assert.throws(() => {
      spawn(oversizedPath, []);
    }, /too long|invalid file/i);
  });

  it("delivers raw Buffers when encoding is null", async () => {
    const chunks = [];
    const pty = spawn("/bin/sh", ["-lc", "printf 'binary-test'"], { encoding: null });

    pty.onData((data) => {
      assert.equal(Buffer.isBuffer(data), true);
      chunks.push(data);
    });

    assert.equal(await pty.exited, 0);
    assert.match(Buffer.concat(chunks).toString("utf8"), /binary-test/);
  });
});
