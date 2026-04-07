# macpty

Minimal macOS-only PTY library for Node.js, built in Zig. No `node-gyp`, no C++ compiler, no Python. Just Zig.

**~310 KB** installed. Zero runtime dependencies. One platform, no dead code.

> Built with AI assistance (Claude Code).

## Origin

Built for an internal macOS app that needed a PTY backend without the `node-gyp` dependency chain. `node-pty` works but requires a C++ toolchain and Python — a non-trivial burden for a distributed Electron app. Since the project was macOS-only and already using Zig for native code, a clean-room PTY implementation made sense: ~400 lines of native code, one platform, no gyp.

## Why not just `child_process.spawn()`?

Regular `spawn()` runs programs without a terminal. That means no colors, no cursor control, no prompts — programs like `vim`, `top`, `htop`, or interactive shells won't work. A PTY (pseudo-terminal) makes the subprocess think it's connected to a real terminal. Colors, line editing, full-screen TUIs, and terminal resizing all work as expected.

## Use Cases

### Terminal emulators — Electron, Tauri, web apps

```typescript
import { spawn } from "macpty";

const pty = spawn("/bin/zsh", [], { cols: 120, rows: 40 });

// Pipe to xterm.js (or any terminal renderer)
pty.onData(data => xterm.write(data));
xterm.onData(data => pty.write(data));

// Handle window resize
window.onresize = () => pty.resize(newCols, newRows);
```

The `Terminal` class can be reused across multiple shell sessions — the UI outlives individual processes:

```typescript
import { spawn, Terminal } from "macpty";

await using terminal = new Terminal({
  cols: 100, rows: 30,
  data: (term, data) => xterm.write(data),  // raw Uint8Array
});

let pty = spawn("/bin/zsh", [], { terminal });
await pty.exited;           // user typed `exit`
pty = spawn("/bin/zsh", [], { terminal });  // respawn into same terminal
```

### Remote shells — WebSocket from a Node.js server

```typescript
import { spawn } from "macpty";

wss.on("connection", (ws) => {
  const pty = spawn("/bin/zsh", [], { encoding: null }); // raw binary

  pty.onData(buf => ws.send(buf));         // zero-copy binary frames
  ws.on("message", msg => pty.write(msg));
  ws.on("close", () => pty.kill());

  // Handle resize messages from client
  ws.on("resize", ({ cols, rows }) => pty.resize(cols, rows));
});
```

### CI / automation — interactive installers, REPLs

```typescript
import { spawn } from "macpty";

const pty = spawn("npx", ["create-next-app"]);

await pty.waitFor("project name");
pty.write("my-app\n");

await pty.waitFor("TypeScript");
pty.write("y\n");

await pty.waitFor("ESLint");
pty.write("y\n");

const exitCode = await pty.exited;
console.log("Done:", exitCode);
```

### Testing — CLI tools with colors, prompts, cursor movement

```typescript
import { spawn } from "macpty";

const pty = spawn("node", ["my-cli.js"]);
const output = await pty.waitFor("? Choose option");

// Verify ANSI color codes are present
assert(output.includes("\x1b[32m"));  // green

// Simulate arrow-down + enter
pty.write("\x1b[B\n");
await pty.exited;
```

### AI agents — real shell for LLMs

```typescript
import { spawn } from "macpty";

const pty = spawn("/bin/zsh");

await pty.waitFor("$");           // wait for prompt
pty.write("ls -la\n");
const output = await pty.waitFor("$");  // wait for next prompt

// Send output to LLM, get next command...
const nextCommand = await llm.decide(output);
pty.write(nextCommand + "\n");

await pty.exited;
```

## API

### `spawn(file?, args?, options?)`

Spawn a process inside a new PTY. Pass `undefined` or `null` for `file` to auto-detect the default shell (`$SHELL` or `/bin/zsh`).

**Options:**

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `cols` | `number` | `80` | Column count |
| `rows` | `number` | `24` | Row count |
| `cwd` | `string` | `process.cwd()` | Working directory |
| `env` | `Record<string, string>` | `process.env` | Environment variables |
| `name` | `string` | `"xterm-256color"` | Sets `TERM` env var |
| `encoding` | `BufferEncoding \| null` | `"utf8"` | `null` for raw Buffers |
| `handleFlowControl` | `boolean` | `false` | Intercept XON/XOFF |
| `terminal` | `Terminal` | — | Attach to reusable Terminal |
| `onExit` | `(code, signal) => void` | — | Convenience exit callback |

**Returns: `Pty`**

| Property / Method | Description |
|-------------------|-------------|
| `.pid` | Child process ID |
| `.cols` / `.rows` | Current dimensions |
| `.process` | Foreground process name (`"zsh"`, `"vim"`, etc.) |
| `.exitCode` | Exit code or `null` if running |
| `.exited` | `Promise<number>` resolving with exit code |
| `.write(data)` | Write string or Buffer to the PTY |
| `.resize(cols, rows)` | Resize (sends SIGWINCH automatically) |
| `.kill(signal?)` | Send signal (default: `"SIGHUP"`) |
| `.pause()` / `.resume()` | Pause/resume reading |
| `.close()` | Close the master fd |
| `.onData(cb)` | Listen for output (returns `IDisposable`) |
| `.onExit(cb)` | Listen for exit (returns `IDisposable`) |
| `.waitFor(pattern, opts?)` | Wait for output to contain string |

### `open(options?)`

Open a PTY pair without spawning a process. Returns `{ master_fd, slave_fd }`.

### `Terminal`

Reusable terminal instance. Delivers raw `Uint8Array` via the `data` callback, bypassing Node.js string encoding. Supports `AsyncDisposable` (`await using`).

## Architecture

```
src/index.ts      → TypeScript API (spawn, Terminal, waitFor, open)
    ↓ N-API
zig/napi.zig      → N-API bindings (~220 lines)
    ↓
zig/pty.zig       → POSIX core: forkpty, openpty, read/write/resize/kill (~170 lines)
    ↓
macOS <util.h>    → forkpty(), the syscall that does all the work
```

Total native code: **~400 lines of Zig.**

## Requirements

- macOS (arm64 or x64)
- [Zig](https://ziglang.org/) 0.15.1+ (build only)
- Node.js 18+

## Build

```bash
zig build --release    # compile native addon
npx tsc                # compile TypeScript
node --test test/      # run tests
```
