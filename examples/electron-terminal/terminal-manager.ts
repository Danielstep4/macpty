/**
 * Electron Terminal Manager
 *
 * Runs in the main process. Manages multiple named terminal sessions, each
 * backed by a real PTY via macpty. The renderer communicates over IPC —
 * see the README for the full wiring.
 */

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, isAbsolute } from "node:path";

import { spawn } from "macpty";
import type { IDisposable, Pty } from "macpty";

// ── Public types ──────────────────────────────────────────────────────────────

export type SessionId = string;

export interface SessionSnapshot {
  id: SessionId;
  title: string;
  shell: string;
  status: "running" | "exited";
  cols: number;
  rows: number;
  exitCode: number | null;
}

export type TerminalEvent =
  | { type: "output"; id: SessionId; data: string }
  | { type: "exit"; id: SessionId; exitCode: number }
  | { type: "sessions-changed"; sessions: SessionSnapshot[] };

// ── Internal runtime state ────────────────────────────────────────────────────

interface Session {
  id: SessionId;
  title: string;
  shell: string;
  pty: Pty | null;
  subs: IDisposable[];
  status: "running" | "exited";
  cols: number;
  rows: number;
  exitCode: number | null;
}

// ── Constants ─────────────────────────────────────────────────────────────────

const DEFAULT_COLS = 100;
const DEFAULT_ROWS = 28;

// ── Manager ───────────────────────────────────────────────────────────────────

export class TerminalManager {
  private sessions = new Map<SessionId, Session>();
  private emit: (event: TerminalEvent) => void;

  constructor(emit: (event: TerminalEvent) => void) {
    this.emit = emit;
  }

  // ── Session lifecycle ───────────────────────────────────────────────────────

  createSession(options?: {
    title?: string;
    cwd?: string;
    cols?: number;
    rows?: number;
  }): SessionSnapshot {
    const id = randomUUID();
    const cols = clamp(options?.cols, DEFAULT_COLS);
    const rows = clamp(options?.rows, DEFAULT_ROWS);
    const shell = resolveShell();
    const title = options?.title ?? `Terminal ${this.sessions.size + 1}`;

    const session: Session = {
      id,
      title,
      shell: basename(shell),
      pty: null,
      subs: [],
      status: "running",
      cols,
      rows,
      exitCode: null,
    };

    this.sessions.set(id, session);

    const cwd =
      options?.cwd && existsSync(options.cwd) ? options.cwd : process.cwd();

    const pty = spawn(shell, resolveShellArgs(shell), {
      cols,
      rows,
      cwd,
      env: buildEnv(),
    });

    session.pty = pty;
    session.subs = [
      pty.onData((data) => {
        const text = typeof data === "string" ? data : data.toString("utf8");
        this.emit({ type: "output", id, data: text });
      }),
      pty.onExit(({ exitCode }) => {
        session.status = "exited";
        session.exitCode = exitCode;
        session.pty = null;
        session.subs = [];
        this.emit({ type: "exit", id, exitCode });
        this.emitSessionsChanged();
      }),
    ];

    this.emitSessionsChanged();
    return this.snapshot(session);
  }

  writeInput(id: SessionId, data: string): void {
    const session = this.require(id);
    if (session.status !== "running") throw new Error("Session is not running.");
    session.pty?.write(data);
  }

  resize(id: SessionId, cols: number, rows: number): void {
    const session = this.sessions.get(id);
    if (!session) return;
    session.cols = clamp(cols, session.cols);
    session.rows = clamp(rows, session.rows);
    if (session.status === "running") {
      session.pty?.resize(session.cols, session.rows);
    }
  }

  restartSession(id: SessionId): SessionSnapshot {
    const session = this.require(id);
    const { title, cols, rows } = session;
    this.destroySession(id);
    return this.createSession({ title, cols, rows });
  }

  closeSession(id: SessionId): void {
    this.require(id);
    this.destroySession(id);
    this.emitSessionsChanged();
  }

  listSessions(): SessionSnapshot[] {
    return [...this.sessions.values()].map((s) => this.snapshot(s));
  }

  /** Call when the app is quitting to clean up all PTY processes. */
  disposeAll(): void {
    for (const id of this.sessions.keys()) this.destroySession(id);
    this.sessions.clear();
  }

  // ── Internal ────────────────────────────────────────────────────────────────

  private destroySession(id: SessionId): void {
    const session = this.sessions.get(id);
    if (!session) return;
    for (const sub of session.subs) sub.dispose();
    if (session.status === "running") {
      session.pty?.kill();
      session.pty?.close();
    }
    this.sessions.delete(id);
  }

  private require(id: SessionId): Session {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`No session: ${id}`);
    return session;
  }

  private snapshot(session: Session): SessionSnapshot {
    return {
      id: session.id,
      title: session.title,
      shell: session.shell,
      status: session.status,
      cols: session.cols,
      rows: session.rows,
      exitCode: session.exitCode,
    };
  }

  private emitSessionsChanged(): void {
    this.emit({ type: "sessions-changed", sessions: this.listSessions() });
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function clamp(value: number | undefined, fallback: number): number {
  if (!value || !Number.isFinite(value)) return fallback;
  return Math.max(20, Math.floor(value));
}

function resolveShell(): string {
  const candidates = [
    process.env.SHELL?.trim(),
    "/bin/zsh",
    "/bin/bash",
    "/bin/sh",
  ].filter((v): v is string => Boolean(v));

  for (const candidate of candidates) {
    if (isAbsolute(candidate) && existsSync(candidate)) return candidate;
  }

  return "/bin/sh";
}

function resolveShellArgs(shell: string): string[] {
  const name = basename(shell);
  if (name === "zsh" || name === "bash") return ["-i", "-l"];
  return [];
}

function buildEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries({
      ...process.env,
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      PATH:
        process.env.PATH ||
        "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    }).filter((entry): entry is [string, string] => typeof entry[1] === "string")
  );
}
