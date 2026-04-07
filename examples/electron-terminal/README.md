# Example: Electron Terminal

This is a self-contained example of how to wire macpty into an Electron app's main process, managing multiple named terminal sessions and exposing them to the renderer over IPC.

## How it works

`TerminalManager` lives in the **main process**. It holds a map of live sessions, each backed by a real PTY. The renderer talks to it through Electron's IPC bridge.

```
Renderer (xterm.js)
  │  ipcRenderer.invoke / ipcRenderer.on
  ▼
Preload (contextBridge)
  │
  ▼
Main process (ipcMain)
  │
  ▼
TerminalManager
  │  spawn / write / resize / kill
  ▼
macpty (PTY process)
```

## Wiring it up

### `main.ts`

```typescript
import { app, BrowserWindow, ipcMain } from "electron";
import { TerminalManager } from "./terminal-manager";

let manager: TerminalManager;

app.whenReady().then(() => {
  const win = new BrowserWindow({ webPreferences: { preload: "preload.js" } });

  manager = new TerminalManager((event) => {
    // Forward all PTY events to the renderer
    win.webContents.send("terminal:event", event);
  });

  ipcMain.handle("terminal:create", (_, opts) => manager.createSession(opts));
  ipcMain.handle("terminal:write",  (_, id, data) => manager.writeInput(id, data));
  ipcMain.handle("terminal:resize", (_, id, cols, rows) => manager.resize(id, cols, rows));
  ipcMain.handle("terminal:restart",(_, id) => manager.restartSession(id));
  ipcMain.handle("terminal:close",  (_, id) => manager.closeSession(id));
  ipcMain.handle("terminal:list",   () => manager.listSessions());

  app.on("before-quit", () => manager.disposeAll());

  win.loadFile("index.html");
});
```

### `preload.ts`

```typescript
import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("terminal", {
  create:  (opts)           => ipcRenderer.invoke("terminal:create", opts),
  write:   (id, data)       => ipcRenderer.invoke("terminal:write", id, data),
  resize:  (id, cols, rows) => ipcRenderer.invoke("terminal:resize", id, cols, rows),
  restart: (id)             => ipcRenderer.invoke("terminal:restart", id),
  close:   (id)             => ipcRenderer.invoke("terminal:close", id),
  list:    ()               => ipcRenderer.invoke("terminal:list"),
  onEvent: (cb) => {
    ipcRenderer.on("terminal:event", (_, event) => cb(event));
    return () => ipcRenderer.removeAllListeners("terminal:event");
  },
});
```

### `renderer.ts` (with xterm.js)

```typescript
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";

const xterm = new Terminal({ cursorBlink: true });
const fit = new FitAddon();
xterm.loadAddon(fit);
xterm.open(document.getElementById("terminal")!);
fit.fit();

// Create a session in the working directory of your choice
const session = await window.terminal.create({
  title: "Shell",
  cwd: "/Users/me/my-project",
});

// Stream PTY output into xterm.js
window.terminal.onEvent((event) => {
  if (event.type === "output" && event.id === session.id) {
    xterm.write(event.data);
  }
});

// Stream keystrokes into the PTY
xterm.onData((data) => window.terminal.write(session.id, data));

// Keep the PTY size in sync with the DOM element
const observer = new ResizeObserver(() => {
  fit.fit();
  window.terminal.resize(session.id, xterm.cols, xterm.rows);
});
observer.observe(document.getElementById("terminal")!);
```

## `TerminalManager` API

| Method | Description |
|--------|-------------|
| `createSession(opts?)` | Spawn a new shell session. Returns a `SessionSnapshot`. |
| `writeInput(id, data)` | Send keystrokes or commands to the PTY. |
| `resize(id, cols, rows)` | Resize the PTY (call after the UI element resizes). |
| `restartSession(id)` | Kill and respawn, keeping the same title and size. |
| `closeSession(id)` | Terminate and remove the session. |
| `listSessions()` | Return snapshots of all current sessions. |
| `disposeAll()` | Kill everything — call on `app.before-quit`. |

Events emitted via the callback:

| Event type | Payload |
|------------|---------|
| `output` | `{ id, data: string }` — raw PTY output chunk |
| `exit` | `{ id, exitCode: number }` — shell exited |
| `sessions-changed` | `{ sessions: SessionSnapshot[] }` — any state change |
