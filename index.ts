import { createRequire } from "module";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { EventEmitter } from "events";

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

// Load the native .node addon
const native = require(resolve(__dirname, "../zig-out/lib/macpty.node"));

// ── Constants ──

const SIGHUP = 1;
const SIGINT = 2;
const SIGQUIT = 3;
const SIGTERM = 15;
const SIGKILL = 9;

const SIGNAL_MAP: Record<string, number> = {
  SIGHUP,
  SIGINT,
  SIGQUIT,
  SIGTERM,
  SIGKILL,
  SIGUSR1: 30,
  SIGUSR2: 31,
};

const XON = "\x11";
const XOFF = "\x13";

// ── Types ──

export interface IDisposable {
  dispose(): void;
}

export interface PtyOptions {
  /** Column count. Default: 80 */
  cols?: number;
  /** Row count. Default: 24 */
  rows?: number;
  /** Working directory. Default: process.cwd() */
  cwd?: string;
  /** Environment variables. Default: process.env */
  env?: Record<string, string | undefined>;
  /** Sets TERM env var. Default: "xterm-256color" */
  name?: string;
  /**
   * String encoding for onData output.
   * - "utf8" (default): onData delivers strings
   * - null: onData delivers raw Buffers (best for WebSocket streaming)
   */
  encoding?: BufferEncoding | null;
  /**
   * Intercept XON/XOFF flow control characters.
   * Useful for programs that use Ctrl-S/Ctrl-Q.
   */
  handleFlowControl?: boolean;
  /** Attach to a reusable Terminal instance */
  terminal?: Terminal;
  /** Convenience exit callback */
  onExit?: (exitCode: number, signal: number) => void;
}

export interface ExitEvent {
  exitCode: number;
  signal: number;
}

export interface OpenResult {
  master_fd: number;
  slave_fd: number;
}

const MAX_CAPTURE_LENGTH = 128 * 1024;
const ERROR_TAIL_LENGTH = 200;

function appendBounded(buffer: string, chunk: string, maxLength = MAX_CAPTURE_LENGTH): string {
  if (chunk.length >= maxLength) {
    return chunk.slice(-maxLength);
  }

  const next = buffer + chunk;
  if (next.length <= maxLength) {
    return next;
  }

  return next.slice(next.length - maxLength);
}

// ── Terminal Class ──
// Reusable across multiple spawns. Useful for terminal emulators
// where the UI outlives individual shell sessions.

export class Terminal {
  private _cols: number;
  private _rows: number;
  private _onData?: (terminal: Terminal, data: Uint8Array) => void;
  private _pty: Pty | null = null;
  private _closed = false;

  constructor(options?: {
    cols?: number;
    rows?: number;
    data?: (terminal: Terminal, data: Uint8Array) => void;
  }) {
    this._cols = options?.cols ?? 80;
    this._rows = options?.rows ?? 24;
    this._onData = options?.data;
  }

  get cols(): number {
    return this._cols;
  }
  get rows(): number {
    return this._rows;
  }

  /** @internal Called by Pty to deliver data */
  _deliverData(data: Buffer): void {
    if (this._onData) {
      this._onData(
        this,
        new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      );
    }
  }

  /** @internal Attach a Pty */
  _attach(pty: Pty): void {
    this._pty = pty;
  }

  /** @internal Detach a Pty */
  _detach(): void {
    this._pty = null;
  }

  close(): void {
    if (this._closed) return;
    this._closed = true;
    this._pty = null;
  }

  /** Support `await using terminal = new Terminal(...)` */
  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }
}

// ── Pty Class ──

export class Pty extends EventEmitter {
  readonly pid: number;
  private _masterFd: number;
  private _cols: number;
  private _rows: number;
  private _encoding: BufferEncoding | null;
  private _exitCode: number | null = null;
  private _signalCode: number | null = null;
  private _pollTimer: ReturnType<typeof setInterval> | null = null;
  private _closed = false;
  private _handleFlowControl: boolean;
  private _paused = false;
  private _terminal: Terminal | null = null;
  private _waitBuffer = "";

  readonly exited: Promise<number>;

  constructor(file: string, args: string[] = [], options: PtyOptions = {}) {
    super();

    this._cols = options.cols ?? 80;
    this._rows = options.rows ?? 24;
    this._encoding = options.encoding === undefined ? "utf8" : options.encoding;
    this._handleFlowControl = options.handleFlowControl ?? false;

    // Build environment with TERM set
    const baseEnv = options.env ?? process.env;
    const termName = options.name ?? "xterm-256color";
    const env = { ...baseEnv, TERM: termName };

    const envp = Object.entries(env)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${k}=${v}`);

    const result = native.spawn(
      file,
      [file, ...args],
      envp,
      options.cwd ?? null,
      this._cols,
      this._rows
    );

    this._masterFd = result.master_fd;
    this.pid = result.pid;

    // Attach terminal if provided
    if (options.terminal) {
      this._terminal = options.terminal;
      this._terminal._attach(this);
    }

    // Convenience exit callback
    if (options.onExit) {
      this.on("exit", (e: ExitEvent) => options.onExit!(e.exitCode, e.signal));
    }

    // Set up exit promise
    this.exited = new Promise<number>((resolve) => {
      this.once("exit", (e: ExitEvent) => resolve(e.exitCode));
    });

    this._startPolling();
  }

  get cols(): number {
    return this._cols;
  }
  get rows(): number {
    return this._rows;
  }
  get exitCode(): number | null {
    return this._exitCode;
  }

  /** The foreground process name (e.g. "zsh", "vim", "node"). */
  get process(): string {
    const name = native.getProcessName(this.pid);
    return name ?? "";
  }

  // ── Core I/O ──

  /** Write data to the PTY. Handles flow control if enabled. */
  write(data: string | Buffer): void {
    if (this._closed) return;

    if (this._handleFlowControl && typeof data === "string") {
      if (data === XOFF) {
        this._paused = true;
        return;
      }
      if (data === XON) {
        this._paused = false;
        return;
      }
    }

    const buf = typeof data === "string" ? Buffer.from(data) : data;
    let offset = 0;

    while (offset < buf.length) {
      const written = native.write(this._masterFd, buf.subarray(offset));
      if (written <= 0) {
        throw new Error("PTY write failed");
      }

      offset += written;
    }
  }

  /** Resize the PTY. Sends SIGWINCH to the child automatically. */
  resize(cols: number, rows: number): void {
    if (this._closed) return;
    this._cols = cols;
    this._rows = rows;
    native.resize(this._masterFd, cols, rows);
  }

  /** Send a signal to the child process. Default: SIGHUP. */
  kill(signal: string | number = "SIGHUP"): void {
    const sig =
      typeof signal === "string" ? (SIGNAL_MAP[signal] ?? SIGHUP) : signal;
    native.kill(this.pid, sig);
  }

  /** Pause reading from the PTY (data buffered in kernel). */
  pause(): void {
    this._paused = true;
  }

  /** Resume reading from the PTY. */
  resume(): void {
    this._paused = false;
  }

  /** Close the PTY master fd and stop polling. */
  close(): void {
    if (this._closed) return;
    this._closed = true;
    this._stopPolling();
    native.close(this._masterFd);
    if (this._terminal) {
      this._terminal._detach();
      this._terminal = null;
    }
  }

  // ── Event Registration ──

  onData(cb: (data: string | Buffer) => void): IDisposable {
    this.on("data", cb);
    return { dispose: () => this.off("data", cb) };
  }

  onExit(cb: (e: ExitEvent) => void): IDisposable {
    this.on("exit", cb);
    return { dispose: () => this.off("exit", cb) };
  }

  // ── AI Agent / Automation helpers ──

  /**
   * Wait until the PTY output contains the given pattern.
   * Returns all output collected since spawn (or last waitFor).
   *
   * Perfect for AI agents:
   *   await pty.waitFor("$");          // wait for prompt
   *   pty.write("npm test\n");
   *   const output = await pty.waitFor("$");
   *
   * @param pattern - String to search for in output
   * @param options.timeout - Timeout in ms (default: 30000)
   * @throws If pattern not found within timeout
   */
  waitFor(pattern: string, options?: { timeout?: number }): Promise<string> {
    const timeout = options?.timeout ?? 30_000;

    return new Promise((resolve, reject) => {
      if (this._waitBuffer.includes(pattern)) {
        const result = this._waitBuffer;
        this._waitBuffer = "";
        return resolve(result);
      }

      const timer = setTimeout(() => {
        cleanup();
        reject(
          new Error(
            `waitFor("${pattern}") timed out after ${timeout}ms. ` +
              `Collected: ${this._waitBuffer.slice(-ERROR_TAIL_LENGTH)}`
          )
        );
      }, timeout);

      const onData = () => {
        if (this._waitBuffer.includes(pattern)) {
          cleanup();
          const result = this._waitBuffer;
          this._waitBuffer = "";
          resolve(result);
        }
      };

      const onExit = () => {
        cleanup();
        reject(
          new Error(
            `Process exited before "${pattern}" was found. ` +
              `Collected: ${this._waitBuffer.slice(-ERROR_TAIL_LENGTH)}`
          )
        );
      };

      const cleanup = () => {
        clearTimeout(timer);
        this.off("data", onData);
        this.off("exit", onExit);
      };

      this.on("data", onData);
      this.on("exit", onExit);
    });
  }

  // ── Internal polling ──

  private _startPolling(): void {
    this._pollTimer = setInterval(() => this._poll(), 5);

    // Don't let the poll timer keep the process alive if the user
    // forgets to close. unref() lets Node.js exit naturally.
    if (this._pollTimer.unref) {
      this._pollTimer.unref();
    }
  }

  private _stopPolling(): void {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }

  private _emitData(buf: Buffer): void {
    // Deliver to Terminal if attached (raw Uint8Array, bypasses encoding)
    if (this._terminal) {
      this._terminal._deliverData(buf);
    }

    // Deliver to EventEmitter listeners
    if (this._encoding) {
      const str = buf.toString(this._encoding);
      this._waitBuffer = appendBounded(this._waitBuffer, str);
      this.emit("data", str);
    } else {
      const str = buf.toString("utf8");
      this._waitBuffer = appendBounded(this._waitBuffer, str);
      this.emit("data", buf);
    }
  }

  private _drainRemaining(): void {
    if (this._paused || this._closed) return;
    let buf: Buffer | null;
    while ((buf = native.read(this._masterFd, 65536)) !== null) {
      this._emitData(buf);
    }
  }

  private _poll(): void {
    // Read available data (unless paused)
    if (!this._paused) {
      while (!this._closed) {
        const buf: Buffer | null = native.read(this._masterFd, 65536);
        if (buf === null) break;
        this._emitData(buf);
      }
    }

    // Check for exit
    if (this._exitCode === null) {
      const result = native.waitExit(this.pid);
      if (result.exited) {
        this._exitCode = result.exit_code;
        this._signalCode = result.signal_code;

        // Drain any remaining output before emitting exit
        this._drainRemaining();

        this._stopPolling();
        this.emit("exit", {
          exitCode: result.exit_code,
          signal: result.signal_code,
        } satisfies ExitEvent);
        this.close();
      }
    }
  }
}

// ── Public API ──

/**
 * Spawn a process inside a new PTY.
 *
 * @param file - Program to execute. Pass undefined/null to auto-detect
 *               the default shell ($SHELL or /bin/zsh).
 * @param args - Arguments (default: [])
 * @param options - PTY options
 *
 * @example Terminal emulator (Electron / Tauri / web app)
 * ```ts
 * const pty = spawn("/bin/zsh", [], { cols: 120, rows: 40 });
 * pty.onData(data => xterm.write(data));  // pipe to xterm.js
 * xterm.onData(data => pty.write(data));  // pipe keystrokes back
 * pty.resize(newCols, newRows);           // on window resize
 * ```
 *
 * @example Remote shell over WebSocket
 * ```ts
 * const pty = spawn("/bin/zsh", [], { encoding: null }); // raw binary
 * pty.onData(buf => ws.send(buf));    // zero-copy binary frames
 * ws.on("message", msg => pty.write(msg));
 * ```
 *
 * @example AI agent
 * ```ts
 * const pty = spawn("/bin/zsh");
 * await pty.waitFor("$");             // wait for shell prompt
 * pty.write("npm test\n");
 * const output = await pty.waitFor("$");
 * // parse output, decide next action...
 * ```
 *
 * @example CI / automation (interactive installers)
 * ```ts
 * const pty = spawn("npx", ["create-next-app"]);
 * await pty.waitFor("project name");
 * pty.write("my-app\n");
 * await pty.waitFor("TypeScript");
 * pty.write("y\n");
 * const code = await pty.exited;
 * ```
 *
 * @example Testing CLI tools with colors / prompts
 * ```ts
 * const pty = spawn("node", ["my-cli.js"]);
 * const output = await pty.waitFor("? Choose option");
 * assert(output.includes("\x1b[32m")); // verify color codes
 * pty.write("\x1b[B\n");              // arrow-down + enter
 * await pty.exited;
 * ```
 *
 * @example Reusable Terminal (Electron — survives shell restarts)
 * ```ts
 * await using terminal = new Terminal({
 *   cols: 100, rows: 30,
 *   data: (term, data) => xterm.write(data),
 * });
 * let pty = spawn("/bin/zsh", [], { terminal });
 * await pty.exited; // shell exited
 * pty = spawn("/bin/zsh", [], { terminal }); // respawn into same terminal
 * ```
 */
export function spawn(
  file?: string | null,
  args?: string[],
  options?: PtyOptions
): Pty {
  const resolvedFile = file ?? process.env.SHELL ?? "/bin/zsh";
  return new Pty(resolvedFile, args ?? [], options);
}

/**
 * Open a PTY pair without spawning a process.
 * Returns raw file descriptors for advanced use cases where
 * you control the child process yourself.
 *
 * @example
 * ```ts
 * import { open } from "macpty";
 * import { spawn as cpSpawn } from "child_process";
 *
 * const { master_fd, slave_fd } = open({ cols: 80, rows: 24 });
 * const child = cpSpawn("vim", [], { stdio: [slave_fd, slave_fd, slave_fd] });
 * ```
 */
export function open(options?: { cols?: number; rows?: number }): OpenResult {
  const cols = options?.cols ?? 80;
  const rows = options?.rows ?? 24;
  return native.openPty(cols, rows);
}

export { Pty as IPty };
