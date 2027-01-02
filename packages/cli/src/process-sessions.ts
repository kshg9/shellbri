import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  formatPortalSessionId,
  readProcessSchema,
  sendInputSchema,
  startProcessSchema,
  stopProcessSchema,
  textToolResult,
  type DeviceToolResult,
} from "@shellbri/protocol";
import { errorResult } from "./truncate.js";
import { resolveCwd } from "./workspace.js";
import { checkCommand } from "./policy.js";
import type { FsToolContext } from "./fs-tools.js";

export const MAX_SESSIONS = 32;
const MAX_OUTPUT_CHARS = 2 * 1024 * 1024;
const MAX_TAIL_CHARS = 512 * 1024;
const MAX_READ_CHARS = 64 * 1024;
const SESSION_TTL_MS = 60 * 60 * 1000;
const STALE_SPOOL_TTL_MS = 24 * 60 * 60 * 1000;
const KILL_GRACE_MS = 2_000;
const SPOOL_FLUSH_TIMEOUT_MS = 250;

export interface ProcessSession {
  id: string;
  command: string;
  cwd: string;
  child: ChildProcess;
  output: string;
  /** Sliding tail buffer populated once `output` hits MAX_OUTPUT_CHARS. */
  tail: string;
  /** Global character offset corresponding to `tail[0]`. */
  tailStart: number;
  /** Total characters emitted across the lifetime of the session. */
  totalChars: number;
  truncated: boolean;
  spoolPath: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  running: boolean;
  startedAt: number;
  exitedAt: number | null;
  timedOut: boolean;
  waiters: Array<() => void>;
  exitWaiters: Array<() => void>;
  outputListeners: Set<(chunk: string) => void>;
  spool: fs.WriteStream;
  /** Resolves once the spool stream has flushed and closed (or errored). */
  spoolClosed: Promise<void>;
  pendingSpoolWrites: number;
  spoolFlushWaiters: Array<() => void>;
}

export class ProcessSessionLimitError extends Error {
  constructor() {
    super(
      `All ${MAX_SESSIONS} process sessions are still running. ` +
        "Stop one with stop_process before starting another."
    );
    this.name = "ProcessSessionLimitError";
  }
}

const sessions = new Map<string, ProcessSession>();
let sweptStaleSpools = false;

function cleanupSpoolFile(spoolPath: string): void {
  void fs.promises.unlink(spoolPath).catch(() => {});
}

function spoolDir(): string {
  const dir = path.join(os.tmpdir(), "shellbri-sessions");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!sweptStaleSpools) {
    sweptStaleSpools = true;
    const cutoff = Date.now() - STALE_SPOOL_TTL_MS;
    void fs.promises
      .readdir(dir)
      .then((entries) =>
        Promise.all(
          entries
            .filter((name) => name.endsWith(".log"))
            .map(async (name) => {
              const full = path.join(dir, name);
              const stat = await fs.promises.stat(full).catch(() => null);
              if (stat && stat.mtimeMs < cutoff) {
                await fs.promises.unlink(full).catch(() => {});
              }
            })
        )
      )
      .catch(() => {});
  }
  return dir;
}

function pruneSessions(now = Date.now()): void {
  for (const [id, session] of sessions) {
    if (!session.running && session.exitedAt !== null && now - session.exitedAt > SESSION_TTL_MS) {
      sessions.delete(id);
      cleanupSpoolFile(session.spoolPath);
    }
  }
}

function notifyOutput(session: ProcessSession): void {
  const waiters = session.waiters.splice(0);
  for (const waiter of waiters) waiter();
}

function notifyExit(session: ProcessSession): void {
  notifyOutput(session);
  const waiters = session.exitWaiters.splice(0);
  for (const waiter of waiters) waiter();
}

function appendOutput(session: ProcessSession, chunk: Buffer | string): void {
  const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
  let overflow = "";
  if (session.output.length < MAX_OUTPUT_CHARS) {
    const remaining = MAX_OUTPUT_CHARS - session.output.length;
    session.output += text.slice(0, remaining);
    if (text.length > remaining) {
      session.truncated = true;
      session.tailStart = MAX_OUTPUT_CHARS;
      overflow = text.slice(remaining);
    }
  } else {
    session.truncated = true;
    overflow = text;
  }
  if (overflow.length > 0) {
    session.tail += overflow;
    if (session.tail.length > MAX_TAIL_CHARS) {
      const drop = session.tail.length - MAX_TAIL_CHARS;
      session.tail = session.tail.slice(drop);
      session.tailStart += drop;
    }
  }
  session.totalChars += text.length;
  try {
    session.pendingSpoolWrites++;
    session.spool.write(text, () => {
      session.pendingSpoolWrites--;
      if (session.pendingSpoolWrites === 0) {
        const waiters = session.spoolFlushWaiters.splice(0);
        for (const waiter of waiters) waiter();
      }
    });
  } catch {
    session.pendingSpoolWrites = Math.max(0, session.pendingSpoolWrites - 1);
    if (session.pendingSpoolWrites === 0) {
      const waiters = session.spoolFlushWaiters.splice(0);
      for (const waiter of waiters) waiter();
    }
    // The spool file is best effort; the in-memory buffer still has the tail.
  }
  for (const listener of [...session.outputListeners]) {
    try {
      listener(text);
    } catch {
      // Live listeners are best effort and must not break process output.
    }
  }
  notifyOutput(session);
}

/** Subscribe to live output chunks from a process session. Returns an unsubscribe function. */
export function subscribeProcessOutput(
  session: ProcessSession,
  listener: (chunk: string) => void
): () => void {
  session.outputListeners.add(listener);
  return () => {
    session.outputListeners.delete(listener);
  };
}

/** Sends a signal to the process group (POSIX) or the child directly. */
export function killProcessSession(session: ProcessSession, signal: NodeJS.Signals): void {
  const child = session.child;
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform !== "win32" && child.pid !== undefined) {
      process.kill(-child.pid, signal);
      return;
    }
  } catch {
    // Fall through to the direct kill.
  }
  try {
    child.kill(signal);
  } catch {
    // The child may have already exited.
  }
}

let shellWrapper: string[] = [];

/** Sets a command prefix, such as ["nix", "develop", "-c"], for every shell command. */
export function setShellWrapper(argv: string[]): void {
  shellWrapper = [...argv];
}

function hasFileUpward(start: string, name: string): boolean {
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, name))) return true;
    if (dir === path.dirname(dir)) return false;
  }
}

function shellFor(command: string, cwd: string): { shell: string; args: string[] } {
  const base = plainShellFor(command);
  const [wrapper, ...wrapperArgs] = shellWrapper;
  if (wrapper === undefined) return base;
  // `nix develop` fails outside a flake, so run those commands unwrapped.
  if (wrapper === "nix" && wrapperArgs[0] === "develop" && !hasFileUpward(cwd, "flake.nix")) {
    return base;
  }
  return { shell: wrapper, args: [...wrapperArgs, base.shell, ...base.args] };
}

function plainShellFor(command: string): { shell: string; args: string[] } {
  if (process.platform === "win32") {
    return { shell: process.env.ComSpec ?? "cmd.exe", args: ["/d", "/s", "/c", command] };
  }
  return { shell: "/bin/sh", args: ["-c", command] };
}

/** Starts a shell command in a new session and returns immediately. */
export function startProcessSession(
  command: string,
  cwd: string,
  scope?: { deviceId?: string | undefined; portalId?: string | undefined }
): ProcessSession {
  pruneSessions();
  if (sessions.size >= MAX_SESSIONS) {
    let oldest: ProcessSession | undefined;
    for (const session of sessions.values()) {
      if (!session.running && (oldest === undefined || (session.exitedAt ?? 0) < (oldest.exitedAt ?? 0))) {
        oldest = session;
      }
    }
    if (oldest) {
      sessions.delete(oldest.id);
      cleanupSpoolFile(oldest.spoolPath);
    } else throw new ProcessSessionLimitError();
  }

  const rawId = crypto.randomUUID();
  const id =
    scope?.deviceId && scope?.portalId
      ? formatPortalSessionId(scope.deviceId, scope.portalId, rawId)
      : rawId;
  const spoolPath = path.join(spoolDir(), `${id}.log`);
  const spool = fs.createWriteStream(spoolPath, { mode: 0o600 });
  const spoolClosed = new Promise<void>((resolve) => {
    spool.once("close", () => resolve());
    spool.once("error", () => resolve());
  });
  const { shell, args } = shellFor(command, cwd);
  const child = spawn(shell, args, {
    cwd,
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
  });

  const session: ProcessSession = {
    id,
    command,
    cwd,
    child,
    output: "",
    tail: "",
    tailStart: MAX_OUTPUT_CHARS,
    totalChars: 0,
    truncated: false,
    spoolPath,
    exitCode: null,
    signal: null,
    running: true,
    startedAt: Date.now(),
    exitedAt: null,
    timedOut: false,
    waiters: [],
    exitWaiters: [],
    outputListeners: new Set(),
    spool,
    spoolClosed,
    pendingSpoolWrites: 0,
    spoolFlushWaiters: [],
  };
  sessions.set(id, session);

  child.stdin?.on("error", () => {
    // Ignore EPIPE / closed-stdin errors so writing to a child that closed stdin cannot crash the daemon.
  });
  child.stdout?.on("data", (chunk: Buffer | string) => appendOutput(session, chunk));
  child.stderr?.on("data", (chunk: Buffer | string) => appendOutput(session, chunk));
  child.once("error", (error) => {
    appendOutput(session, `\n[spawn error: ${error.message}]\n`);
    if (session.running) {
      session.running = false;
      session.exitCode = -1;
      session.exitedAt = Date.now();
      spool.end();
      notifyExit(session);
    }
  });
  child.once("close", (code, signal) => {
    if (!session.running) return;
    session.running = false;
    session.exitCode = code;
    session.signal = signal;
    session.exitedAt = Date.now();
    spool.end();
    notifyExit(session);
  });

  return session;
}

export function getProcessSession(id: string): ProcessSession | undefined {
  return sessions.get(id);
}

/**
 * Return the final output tail for an exec result. When the in-memory buffer
 * hit its cap, read the tail bytes from the spool file after it has flushed
 * (for exited sessions) so callers don't snap back to the end of the head
 * buffer retained for read_process cursors. Falls back to the in-memory buffer
 * if the spool file cannot be read.
 */
export async function readSessionTail(
  session: ProcessSession,
  maxBytes: number
): Promise<string> {
  if (!session.truncated) return session.output;
  if (maxBytes <= 0) return "";
  if (!session.running) {
    await session.spoolClosed;
  } else if (session.pendingSpoolWrites > 0) {
    await new Promise<void>((resolve) => {
      let done = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (): void => {
        if (done) return;
        done = true;
        if (timer !== undefined) clearTimeout(timer);
        const index = session.spoolFlushWaiters.indexOf(finish);
        if (index >= 0) session.spoolFlushWaiters.splice(index, 1);
        resolve();
      };
      timer = setTimeout(finish, SPOOL_FLUSH_TIMEOUT_MS);
      timer.unref?.();
      session.spoolFlushWaiters.push(finish);
    });
  }
  try {
    const handle = await fs.promises.open(session.spoolPath, "r");
    try {
      const { size } = await handle.stat();
      if (size === 0) return "";
      const length = Math.min(size, maxBytes);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, size - length);
      let start = 0;
      if (size > length) {
        while (start < bytesRead && (buffer[start]! & 0xc0) === 0x80) start++;
      }
      return buffer.subarray(start, bytesRead).toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return session.output;
  }
}

export function removeProcessSession(id: string): void {
  sessions.delete(id);
}

/** Waits until the session exits or the timeout elapses. */
export function waitForSessionExit(session: ProcessSession, timeoutMs: number): Promise<void> {
  if (!session.running || timeoutMs <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const index = session.exitWaiters.indexOf(finish);
      if (index >= 0) session.exitWaiters.splice(index, 1);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    session.exitWaiters.push(finish);
  });
}

function waitForOutput(session: ProcessSession, cursor: number, waitMs: number): Promise<void> {
  if (!session.running || session.totalChars > cursor || waitMs <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const index = session.waiters.indexOf(finish);
      if (index >= 0) session.waiters.splice(index, 1);
      resolve();
    };
    const timer = setTimeout(finish, waitMs);
    timer.unref?.();
    session.waiters.push(finish);
  });
}

function statusLine(session: ProcessSession): string {
  if (session.running) return "running";
  const exit = session.exitCode !== null ? `exit code ${session.exitCode}` : "no exit code";
  const signal = session.signal !== null ? `, signal ${session.signal}` : "";
  const timedOut = session.timedOut ? ", timed out" : "";
  return `exited (${exit}${signal}${timedOut})`;
}

/** Starts a persistent process session. */
export async function startProcess(
  args: z.infer<typeof startProcessSchema>,
  ctx: FsToolContext,
  signal?: AbortSignal
): Promise<DeviceToolResult> {
  if (signal?.aborted) {
    return errorResult("Cancelled: request cancelled.", "The call was cancelled before the process started.");
  }
  const blocked = checkCommand(ctx.blockedCommands ?? [], args.command);
  if (blocked !== null) {
    return errorResult(
      `Blocked by local policy: ${blocked}.`,
      "Adjust SHELLBRI_BLOCKED_COMMANDS if this is intentional."
    );
  }
  const cwdResult = resolveCwd(ctx.workspaceRoots, args.cwd);
  if (!cwdResult.ok) return errorResult(cwdResult.message);
  if (signal?.aborted) {
    return errorResult("Cancelled: request cancelled.", "The call was cancelled before the process started.");
  }

  let session: ProcessSession;
  try {
    session = startProcessSession(args.command, cwdResult.cwd, {
      deviceId: ctx.deviceId,
      portalId: ctx.portalId,
    });
  } catch (error) {
    if (error instanceof ProcessSessionLimitError) {
      return errorResult(error.message, "Use list_sessions to find one to stop, then retry.");
    }
    throw error;
  }
  return textToolResult(
    `Started process session ${session.id} (pid ${session.child.pid ?? "?"}).\n` +
      `Use read_process with sessionId=${session.id} to read output, send_input to write stdin, ` +
      `stop_process to stop it.\nFull output log: ${session.spoolPath}`
  );
}

/** Reads output from a process session starting at an opaque cursor. */
export async function readProcess(
  args: z.infer<typeof readProcessSchema>
): Promise<DeviceToolResult> {
  const session = getProcessSession(args.sessionId);
  if (!session) {
    return errorResult(
      `Unknown or expired process session: ${args.sessionId}`,
      "Start a new process with start_process or exec."
    );
  }
  let cursor = Math.max(0, Math.min(args.cursor ?? 0, session.totalChars));
  await waitForOutput(session, cursor, args.waitMs ?? 0);

  let chunk = "";
  let end = cursor;
  const notes: string[] = [];

  if (cursor < session.output.length) {
    end = Math.min(session.output.length, cursor + MAX_READ_CHARS);
    chunk = session.output.slice(cursor, end);
  } else if (session.truncated && session.tail.length > 0) {
    if (cursor < session.tailStart) {
      notes.push(`[skipped ${session.tailStart - cursor} chars; full log: ${session.spoolPath}]`);
      cursor = session.tailStart;
    }
    const relStart = cursor - session.tailStart;
    const relEnd = Math.min(session.tail.length, relStart + MAX_READ_CHARS);
    chunk = session.tail.slice(relStart, relEnd);
    end = session.tailStart + relEnd;
  }

  const hasMore = end < session.totalChars;
  if (hasMore) notes.push(`[more output available; call read_process with cursor=${end}]`);
  if (session.truncated) notes.push(`[output buffer truncated; full log: ${session.spoolPath}]`);
  if (chunk.length === 0 && session.running) notes.push("[no new output yet]");

  const body = chunk.length > 0 ? chunk : "";
  return textToolResult(
    `[session ${session.id} ${statusLine(session)} cursor=${end}]\n${body}` +
      (notes.length > 0 ? `\n\n${notes.join("\n")}` : "")
  );
}

/** Writes text to a running process session's stdin. */
export function sendInput(
  args: z.infer<typeof sendInputSchema>,
  ctx?: Pick<FsToolContext, "blockedCommands">
): DeviceToolResult {
  const blocked = checkCommand(ctx?.blockedCommands ?? [], args.input);
  if (blocked !== null) {
    return errorResult(
      `Blocked by local policy: ${blocked}.`,
      "Adjust SHELLBRI_BLOCKED_COMMANDS if this is intentional."
    );
  }
  const session = getProcessSession(args.sessionId);
  if (!session) {
    return errorResult(`Unknown or expired process session: ${args.sessionId}`);
  }
  if (!session.running) {
    return errorResult(`Process session ${session.id} has already exited (${statusLine(session)}).`);
  }
  if (!session.child.stdin || session.child.stdin.destroyed || session.child.stdin.writableEnded) {
    return errorResult(`Process session ${session.id} stdin is closed.`);
  }
  let input = args.input;
  if ((args.newline ?? true) && !input.endsWith("\n")) input += "\n";
  try {
    session.child.stdin.write(input);
  } catch (error) {
    return errorResult(`Could not write to session ${session.id}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return textToolResult(`Sent ${input.length} characters to session ${session.id}.`);
}

/** Stops a process session with a signal, escalating to SIGKILL after a grace period. */
export async function stopProcess(
  args: z.infer<typeof stopProcessSchema>
): Promise<DeviceToolResult> {
  const session = getProcessSession(args.sessionId);
  if (!session) {
    return errorResult(`Unknown or expired process session: ${args.sessionId}`);
  }
  if (!session.running) {
    return textToolResult(`Session ${session.id} already exited (${statusLine(session)}).`);
  }
  killProcessSession(session, args.signal ?? "SIGTERM");
  await waitForSessionExit(session, KILL_GRACE_MS);
  if (session.running) {
    killProcessSession(session, "SIGKILL");
    await waitForSessionExit(session, 1_000);
  }
  return textToolResult(`Session ${session.id} ${statusLine(session)}.`);
}

/** Lists active and recently exited process sessions. */
export function listSessions(): DeviceToolResult {
  pruneSessions();
  if (sessions.size === 0) return textToolResult("No process sessions.");
  const lines = Array.from(sessions.values()).map(
    (session) =>
      `${session.id} [${statusLine(session)}] ${session.command} (cwd ${session.cwd}) log ${session.spoolPath}`
  );
  return textToolResult(lines.join("\n"));
}

/** Kills every running session, used when the daemon stops. */
export function killAllProcessSessions(): void {
  for (const session of sessions.values()) {
    if (session.running) killProcessSession(session, "SIGKILL");
  }
}
