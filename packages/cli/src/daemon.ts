import {
  ATTACH_FILE_TOOL_NAME,
  CLOSE_HEARTBEAT_TIMEOUT,
  CLOSE_PROTOCOL_ERROR,
  CLOSE_REPLACED,
  CLOSE_REVOKED,
  DEFAULT_EXEC_TIMEOUT_MS,
  EXEC_TOOL_NAME,
  PROTOCOL_VERSION,
  execArgsSchema,
  findPathsSchema,
  finishWorkSchema,
  getConfigSchema,
  getMoreResultsArgsSchema,
  grepFilesSchema,
  historySchema,
  listSessionsSchema,
  readProcessSchema,
  sendInputSchema,
  serverToDeviceMessageSchema,
  startProcessSchema,
  startWorkSchema,
  stopProcessSchema,
  stopSearchArgsSchema,
  textToolResult,
  type CallMessage,
  type DeviceToolResult,
  type HelloMessage,
  type ResultMessage,
  type ServerToDeviceMessage,
} from "@shellbri/protocol";
import WebSocket from "ws";
import {
  asArgsRecord,
  DaemonEventBus,
  summarizeToolCall,
  type ToolStatus,
  type WsStatus,
} from "./events.js";
import type { DeviceConfig } from "./config.js";
import { runExec } from "./exec.js";
import {
  attachFile,
  attachFileSchema,
  editFile,
  editFileSchema,
  listDirectory,
  listDirectorySchema,
  readFile,
  readFileSchema,
  writeFile,
  writeFileSchema,
} from "./fs-tools.js";
import {
  getMoreResults,
  startFind,
  startGrep,
  stopSearch,
} from "./search-sessions.js";
import {
  getProcessSession,
  killAllProcessSessions,
  killProcessSession,
  listSessions,
  readProcess,
  sendInput,
  startProcess,
  stopProcess,
} from "./process-sessions.js";
import {
  READ_ONLY_BLOCKED_TOOLS,
  buildPolicy,
  describePolicy,
  type Policy,
} from "./policy.js";
import { portalIdentity } from "./workspace.js";
import { BusySign } from "./busy.js";
import { auditLogPath, DEFAULT_HISTORY_LIMIT, readPortalHistory } from "./audit.js";
import type { DeviceToServerMessage } from "@shellbri/protocol";
import { z } from "zod";

const HANDSHAKE_TIMEOUT_MS = 15_000;
const MAX_EVENT_OUTPUT_CHARS = 64_000;
const MAX_EVENT_DIFF_CHARS = 24_000;
const LIVE_OUTPUT_MAX_CHARS = 24_000;
const LIVE_OUTPUT_THROTTLE_MS = 100;

/** Tool names the daemon can execute locally. */
export const LOCAL_TOOLS = [
  EXEC_TOOL_NAME,
  "read",
  "attach_file",
  "write",
  "edit",
  "ls",
  "find",
  "grep",
  "get_more_results",
  "stop_search",
  "start_process",
  "read_process",
  "send_input",
  "stop_process",
  "list_sessions",
  "get_config",
  "start_work",
  "finish_work",
  "history",
] as const;

const READ_ONLY_BLOCKED_SET = new Set<string>(READ_ONLY_BLOCKED_TOOLS);

const READ_ONLY_ALLOWED_TOOLS = LOCAL_TOOLS.filter(
  (tool) => !READ_ONLY_BLOCKED_SET.has(tool)
);

function invalidArgs(
  tool: string,
  error: z.ZodError
): DeviceToolResult {
  const details = error.issues
    .map((issue) => `${issue.path.join(".") || "args"}: ${issue.message}`)
    .join("; ");
  return textToolResult(`Invalid arguments for ${tool}: ${details}`, true);
}

export class FatalDaemonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FatalDaemonError";
  }
}

export interface DaemonOptions {
  workspaceRoots: string[];
  /** Block exec and mutating/process-control tools; advertise only reads. */
  readOnly?: boolean;
  /** Base delay for the first reconnect; doubles up to reconnectMaxMs. */
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  debug?: boolean;
  cliVersion?: string;
  log?: (line: string) => void;
  errorLog?: (line: string) => void;
  /** Shared event bus for the TUI/audit log; a private bus is created when omitted. */
  events?: DaemonEventBus;
  /** Optional busy sign instance (primarily for testing custom clocks/TTLs). */
  busy?: BusySign;
  /** Optional override for the audit.jsonl path used by the history tool. */
  auditFilePath?: string;
}

function resultText(result: DeviceToolResult): string {
  return result.content
    .map((part) => {
      if (part.type === "text") return part.text;
      if (part.type === "image") return `[image ${part.mimeType}]`;
      if (part.type === "audio") return `[audio ${part.mimeType}]`;
      const resource = part.resource;
      return `[resource ${resource.mimeType ?? "application/octet-stream"}: ${resource.uri}]`;
    })
    .join("\n");
}

function previewText(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 180 ? `${flat.slice(0, 177)}...` : flat;
}

export function appendRollingTail(current: string, chunk: string, maxChars: number): string {
  const combined = current + chunk;
  if (combined.length <= maxChars) return combined;
  let tail = combined.slice(combined.length - maxChars);
  const newline = tail.indexOf("\n");
  if (newline >= 0 && newline < tail.length - 1) tail = tail.slice(newline + 1);
  return tail;
}

function eventOutput(text: string, tool?: string): string {
  if (text.length <= MAX_EVENT_OUTPUT_CHARS) return text;
  if (tool === EXEC_TOOL_NAME || tool === "start_process") {
    return `[truncated]\n${appendRollingTail("", text, MAX_EVENT_OUTPUT_CHARS)}`;
  }
  return `${text.slice(0, MAX_EVENT_OUTPUT_CHARS)}\n[truncated]`;
}

function exitMetadataFor(tool: string, text: string): { exitCode?: number; exitLabel?: string } {
  if (tool !== EXEC_TOOL_NAME) return {};
  const match = /^exit: ([^\r\n]+)/.exec(text);
  if (!match) return {};
  const raw = match[1]!.trim();
  if (/^-?\d+$/.test(raw)) {
    const code = Number.parseInt(raw, 10);
    return { exitCode: code, exitLabel: `exit ${code}` };
  }
  return { exitLabel: raw };
}

function eventDiff(diff: string): string {
  if (diff.length <= MAX_EVENT_DIFF_CHARS) return diff;
  const cut = diff.lastIndexOf("\n", MAX_EVENT_DIFF_CHARS);
  return `${diff.slice(0, cut > 0 ? cut : MAX_EVENT_DIFF_CHARS)}\n[truncated]`;
}

function isBlockedMessage(text: string): boolean {
  return (
    /blocked by (?:local )?policy/i.test(text) ||
    /refusing to touch the daemon credential file/i.test(text) ||
    /daemon paused by user/i.test(text) ||
    /read-only mode/i.test(text) ||
    /^Refused: project is busy/i.test(text)
  );
}

function stripSensitiveArgs(args: unknown): Record<string, unknown> {
  const record = asArgsRecord(args);
  if (!("lockId" in record)) return record;
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === "lockId") continue;
    sanitized[key] = value;
  }
  return sanitized;
}

function prependWarning(result: DeviceToolResult, warning: string): DeviceToolResult {
  const firstTextIndex = result.content.findIndex((part) => part.type === "text");
  if (firstTextIndex === -1) {
    return {
      ...result,
      content: [{ type: "text", text: warning }, ...result.content],
    };
  }
  const updated = result.content.map((part, index) =>
    index === firstTextIndex && part.type === "text"
      ? { type: "text" as const, text: `${warning}\n\n${part.text}` }
      : part
  );
  return { ...result, content: updated };
}

function busyWarning(busy: { note: string; ago: string }): string {
  return `Warning: project is busy ("${busy.note}", started ${busy.ago} ago) and this call did not include the matching lockId.`;
}

function busyRefusal(busy: { note: string; ago: string }): DeviceToolResult {
  return textToolResult(
    `Refused: project is busy ("${busy.note}", started ${busy.ago} ago). Pass the matching lockId from start_work, or wait until work finishes.`,
    true
  );
}

function classifyResult(result: DeviceToolResult, text: string): ToolStatus {
  if (!result.isError) return "ok";
  return isBlockedMessage(text) ? "blocked" : "error";
}

function wsUrl(origin: string, portalId?: string, portalName?: string): string {
  const url = new URL(origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/device/ws";
  url.search = "";
  if (portalId) url.searchParams.set("portalId", portalId);
  if (portalName) url.searchParams.set("portalName", portalName);
  url.hash = "";
  return url.toString();
}

/**
 * Keeps a paired device connected to the cloud: opens /device/ws with the saved
 * credential, answers heartbeats, runs tool calls, and reconnects with bounded
 * exponential backoff until stopped or the credential is revoked/replaced.
 */
export class DeviceDaemon {
  readonly events: DaemonEventBus;
  readonly busy: BusySign;
  readonly portalId: string;
  readonly portalName: string;
  private readonly config: DeviceConfig;
  private readonly options: Required<Omit<DaemonOptions, "busy" | "auditFilePath">> & {
    auditFilePath?: string;
  };

  private socket: WebSocket | null = null;
  private stopped = false;
  private paused = false;
  private reconnectAttempt = 0;
  private connectedOnce = false;
  private readonly pending = new Map<string, AbortController>();
  private readonly pendingTools = new Map<string, string>();
  private readonly cancelReasons = new Map<string, string>();
  private readonly callSessions = new Map<string, string>();
  private sleepTimer: NodeJS.Timeout | null = null;
  private sleepResolve: (() => void) | null = null;
  private keepaliveInterval: NodeJS.Timeout | null = null;
  private keepaliveTimeout: NodeJS.Timeout | null = null;
  private lastWsStatus: WsStatus | null = null;

  private readonly log: (line: string) => void;
  private readonly errorLog: (line: string) => void;
  private readonly debug: (line: string) => void;
  private readonly policy: Policy;

  constructor(config: DeviceConfig, options: DaemonOptions) {
    this.config = config;
    this.events = options.events ?? new DaemonEventBus();
    this.busy = options.busy ?? new BusySign();
    const defaultLog = (line: string): void => console.log(line);
    const defaultErrorLog = (line: string): void => console.error(line);
    this.options = {
      workspaceRoots: options.workspaceRoots,
      readOnly: options.readOnly ?? false,
      reconnectBaseMs: options.reconnectBaseMs ?? 1_000,
      reconnectMaxMs: options.reconnectMaxMs ?? 30_000,
      debug: options.debug ?? false,
      cliVersion: options.cliVersion ?? "0.1.0",
      log: options.log ?? defaultLog,
      errorLog: options.errorLog ?? defaultErrorLog,
      events: this.events,
      ...(options.auditFilePath !== undefined ? { auditFilePath: options.auditFilePath } : {}),
    };
    this.policy = buildPolicy(this.options.workspaceRoots, {
      readOnly: this.options.readOnly,
    });
    const identity = portalIdentity(this.options.workspaceRoots[0] ?? process.cwd());
    this.portalId = identity.portalId;
    this.portalName = identity.portalName;
    this.log = this.options.log;
    this.errorLog = this.options.errorLog;
    this.debug = this.options.debug
      ? (line) => this.errorLog(`[debug] ${line}`)
      : () => undefined;
  }

  isPaused(): boolean {
    return this.paused;
  }

  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    this.events.emit("daemon:paused", { paused });
  }

  togglePaused(): boolean {
    this.setPaused(!this.paused);
    return this.paused;
  }

  /** Sends SIGTERM to an active exec/start_process call or its process session. */
  cancelCall(callId: string, reason = "cancelled by user (SIGTERM)"): boolean {
    let acted = false;
    const tool = this.pendingTools.get(callId);
    const controller = this.pending.get(callId);
    if (controller && (tool === EXEC_TOOL_NAME || tool === "start_process")) {
      this.cancelReasons.set(callId, reason);
      controller.abort();
      acted = true;
    }
    const sessionId = this.callSessions.get(callId);
    if (sessionId !== undefined) {
      const session = getProcessSession(sessionId);
      if (session) {
        if (session.running) {
          killProcessSession(session, "SIGTERM");
          acted = true;
        }
      } else {
        this.callSessions.delete(callId);
      }
    }
    return acted;
  }

  private setWsStatus(status: WsStatus): void {
    if (this.lastWsStatus === status) return;
    this.lastWsStatus = status;
    this.events.emit("ws:status", {
      status,
      device: {
        id: this.config.deviceId,
        name: this.config.name,
        origin: this.config.origin,
        platform: this.config.platform,
      },
    });
  }

  private toolContext(onDiff?: (diff: string) => void) {
    return {
      workspaceRoots: this.options.workspaceRoots,
      blockedPaths: this.policy.blockedPaths,
      blockedCommands: this.policy.blockedCommands,
      deviceId: this.config.deviceId,
      portalId: this.portalId,
      ...(onDiff ? { onDiff } : {}),
    };
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.setWsStatus("offline");
    this.abortPending("Daemon stopped.");
    killAllProcessSessions();
    this.callSessions.clear();
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try {
        socket.close(1000, "daemon stopped");
      } catch {
        socket.terminate();
      }
    }
    if (this.sleepResolve) {
      const resolve = this.sleepResolve;
      this.sleepResolve = null;
      if (this.sleepTimer !== null) clearTimeout(this.sleepTimer);
      this.sleepTimer = null;
      resolve();
    }
  }

  /** Runs until stopped; throws FatalDaemonError when the credential is dead. */
  async run(): Promise<void> {
    this.setWsStatus("connecting");
    while (!this.stopped) {
      const outcome = await this.connectOnce();
      if (this.stopped) break;
      if (outcome.fatal) {
        this.setWsStatus("offline");
        throw new FatalDaemonError(outcome.message);
      }
      this.setWsStatus("reconnecting");
      const delay = this.nextBackoff();
      this.errorLog(
        `Connection lost (${outcome.message}). Reconnecting in ${Math.ceil(delay / 1000)}s...`
      );
      await this.sleep(delay);
    }
  }

  private connectOnce(): Promise<{ fatal: boolean; message: string }> {
    return new Promise((resolve) => {
      if (this.stopped) {
        resolve({ fatal: false, message: "stopped" });
        return;
      }

      const ws = new WebSocket(wsUrl(this.config.origin, this.portalId, this.portalName), {
        headers: { Authorization: `Bearer ${this.config.credential}` },
        handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
        maxPayload: 32 * 1024 * 1024,
      });
      this.socket = ws;

      let settled = false;
      const settle = (outcome: { fatal: boolean; message: string }): void => {
        if (settled) return;
        settled = true;
        this.stopKeepalive();
        if (this.socket === ws) this.socket = null;
        this.abortPending(outcome.fatal ? outcome.message : "Device disconnected.");
        resolve(outcome);
      };

      ws.on("open", () => {
        this.send(ws, {
          type: "hello",
          protocolVersion: PROTOCOL_VERSION,
          deviceId: this.config.deviceId,
          name: this.config.name,
          portalId: this.portalId,
          portalName: this.portalName,
          platform: this.config.platform,
          arch: process.arch,
          cliVersion: this.options.cliVersion ?? "0.1.0",
          workspaceRoots: this.options.workspaceRoots,
          capabilities: this.options.readOnly
            ? [...READ_ONLY_ALLOWED_TOOLS]
            : [...LOCAL_TOOLS],
        } satisfies HelloMessage);
        this.debug("socket open; hello sent");
      });

      ws.on("message", (data: WebSocket.RawData, isBinary: boolean) => {
        if (isBinary) return;
        this.onMessage(ws, data.toString());
      });

      ws.on("unexpected-response", (_request, response) => {
        const status = response.statusCode ?? 0;
        response.resume();
        if (status === 401) {
          settle({
            fatal: true,
            message: "Device credential was rejected. Run `shellbri connect --force` to pair again.",
          });
        } else {
          settle({ fatal: false, message: `server returned HTTP ${status}` });
        }
        ws.terminate();
      });

      ws.on("error", (error) => {
        this.debug(`socket error: ${error.message}`);
        settle({ fatal: false, message: error.message });
      });

      ws.on("close", (code, reasonBuffer) => {
        const reason = reasonBuffer.toString() || "connection closed";
        this.debug(`socket closed: ${code} ${reason}`);
        if (code === CLOSE_REVOKED) {
          settle({ fatal: true, message: "This device was revoked. Run `shellbri connect` to pair again." });
        } else if (code === CLOSE_REPLACED) {
          settle({
            fatal: true,
            message: "Another daemon connected for this folder. Stop the other process and try again.",
          });
        } else if (code === CLOSE_PROTOCOL_ERROR) {
          settle({ fatal: true, message: `Server rejected the connection: ${reason}` });
        } else if (code === CLOSE_HEARTBEAT_TIMEOUT) {
          settle({ fatal: false, message: "heartbeat timed out" });
        } else if (this.stopped) {
          settle({ fatal: false, message: "stopped" });
        } else {
          settle({ fatal: false, message: code === 1006 ? "connection lost" : `closed (${code})` });
        }
      });
    });
  }

  private startKeepalive(ws: WebSocket): void {
    this.stopKeepalive();
    this.keepaliveInterval = setInterval(() => {
      if (this.socket !== ws || ws.readyState !== WebSocket.OPEN) {
        this.stopKeepalive();
        return;
      }
      if (this.keepaliveTimeout !== null) return;
      try {
        // Plain "ping" text frame is answered by Cloudflare's hibernation auto-response
        // without waking the Durable Object.
        ws.send("ping");
      } catch {
        this.stopKeepalive();
        ws.terminate();
        return;
      }
      this.keepaliveTimeout = setTimeout(() => {
        this.keepaliveTimeout = null;
        if (this.socket === ws) {
          this.debug("keepalive pong timed out; terminating socket");
          ws.terminate();
        }
      }, 10_000);
      this.keepaliveTimeout.unref?.();
    }, 30_000);
    this.keepaliveInterval.unref?.();
  }

  private stopKeepalive(): void {
    if (this.keepaliveInterval !== null) {
      clearInterval(this.keepaliveInterval);
      this.keepaliveInterval = null;
    }
    if (this.keepaliveTimeout !== null) {
      clearTimeout(this.keepaliveTimeout);
      this.keepaliveTimeout = null;
    }
  }

  private onMessage(ws: WebSocket, text: string): void {
    if (ws !== this.socket) return;
    if (text === "pong") {
      if (this.keepaliveTimeout !== null) {
        clearTimeout(this.keepaliveTimeout);
        this.keepaliveTimeout = null;
      }
      return;
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      this.debug("ignoring invalid JSON from server");
      return;
    }
    const parsed = serverToDeviceMessageSchema.safeParse(json);
    if (!parsed.success) {
      this.debug("ignoring unrecognized server message");
      return;
    }
    const message = parsed.data;
    switch (message.type) {
      case "welcome":
        this.reconnectAttempt = 0;
        this.setWsStatus("online");
        this.startKeepalive(ws);
        if (this.connectedOnce) {
          this.log(`Reconnected to ${this.config.origin} as "${this.config.name}".`);
        } else {
          this.connectedOnce = true;
          this.log(`Connected to ${this.config.origin} as "${this.config.name}". Press Ctrl+C to stop.`);
        }
        return;
      case "ping":
        this.send(ws, { type: "pong", id: message.id });
        return;
      case "call":
        void this.handleCall(ws, message);
        return;
      case "cancel": {
        this.cancelCall(message.id, message.reason);
        return;
      }
    }
  }

  private async handleCall(ws: WebSocket, call: CallMessage): Promise<void> {
    const startedAt = Date.now();
    const safeArgs = stripSensitiveArgs(call.args);
    this.events.emit("tool:start", {
      callId: call.id,
      tool: call.tool,
      summary: summarizeToolCall(call.tool, safeArgs),
      args: safeArgs,
      startedAt,
    });

    if (this.paused) {
      const result = textToolResult("Daemon paused by user", true);
      this.emitToolEnd(call.id, call.tool, startedAt, result);
      this.send(ws, { type: "result", id: call.id, ok: true, result } satisfies ResultMessage);
      return;
    }

    if (this.options.readOnly && READ_ONLY_BLOCKED_SET.has(call.tool)) {
      const result = textToolResult(
        `Tool "${call.tool}" is disabled: daemon is running in read-only mode.`,
        true
      );
      this.emitToolEnd(call.id, call.tool, startedAt, result);
      this.send(ws, { type: "result", id: call.id, ok: true, result } satisfies ResultMessage);
      return;
    }

    const controller = new AbortController();
    this.pending.set(call.id, controller);
    this.pendingTools.set(call.id, call.tool);
    let capturedDiff: string | undefined;
    let stopLiveOutput: (() => void) | undefined;
    const toolCtx = this.toolContext((diff) => {
      capturedDiff = eventDiff(diff);
    });
    let result: DeviceToolResult | undefined;
    let eventResultOverride: DeviceToolResult | undefined;
    let failure: string | undefined;
    try {
      switch (call.tool) {
        case EXEC_TOOL_NAME: {
          const parsed = execArgsSchema.safeParse(call.args);
          if (!parsed.success) {
            const details = parsed.error.issues
              .map((issue) => `${issue.path.join(".") || "args"}: ${issue.message}`)
              .join("; ");
            result = textToolResult(`Invalid arguments for exec: ${details}`, true);
            break;
          }
          const guard = this.busy.beginCall(parsed.data.lockId);
          const timeoutMs = Math.max(
            100,
            Math.min(parsed.data.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS, call.deadlineMs)
          );
          let liveTail = "";
          let liveNewlines = 0;
          let liveChars = 0;
          let liveLastChar = "";
          let liveTimer: NodeJS.Timeout | null = null;
          const flushLive = (): void => {
            liveTimer = null;
            if (liveChars === 0) return;
            const totalLines = liveNewlines + (liveLastChar !== "\n" ? 1 : 0);
            this.events.emit("tool:output", {
              callId: call.id,
              output: liveTail,
              totalLines,
            });
          };
          const onLiveOutput = (chunk: string): void => {
            if (chunk.length === 0) return;
            liveChars += chunk.length;
            for (let index = 0; index < chunk.length; index++) {
              if (chunk.charCodeAt(index) === 10) liveNewlines++;
            }
            liveLastChar = chunk[chunk.length - 1]!;
            liveTail = appendRollingTail(liveTail, chunk, LIVE_OUTPUT_MAX_CHARS);
            if (liveTimer === null) {
              liveTimer = setTimeout(flushLive, LIVE_OUTPUT_THROTTLE_MS);
              liveTimer.unref?.();
            }
          };
          stopLiveOutput = (): void => {
            if (liveTimer !== null) {
              clearTimeout(liveTimer);
              liveTimer = null;
            }
          };
          try {
            result = await runExec(
              { ...parsed.data, timeoutMs },
              {
                workspaceRoots: this.options.workspaceRoots,
                timeoutMs,
                signal: controller.signal,
                getCancelReason: () => this.cancelReasons.get(call.id),
                blockedCommands: this.policy.blockedCommands,
                onOutput: onLiveOutput,
                deviceId: this.config.deviceId,
                portalId: this.portalId,
              }
            );
          } finally {
            guard.release();
          }
          if (!guard.matching && guard.busy) {
            result = prependWarning(result, busyWarning(guard.busy));
          }
          break;
        }
        case "read": {
          const parsed = readFileSchema.safeParse(call.args);
          if (!parsed.success) {
            result = invalidArgs(call.tool, parsed.error);
            break;
          }
          result = await readFile(parsed.data, toolCtx);
          break;
        }
        case ATTACH_FILE_TOOL_NAME: {
          const parsed = attachFileSchema.safeParse(call.args);
          if (!parsed.success) {
            result = invalidArgs(call.tool, parsed.error);
            break;
          }
          result = await attachFile(parsed.data, toolCtx);
          break;
        }
        case "write": {
          const parsed = writeFileSchema.safeParse(call.args);
          if (!parsed.success) {
            result = invalidArgs(call.tool, parsed.error);
            break;
          }
          const guard = this.busy.beginCall(parsed.data.lockId);
          if (!guard.matching && guard.busy) {
            result = busyRefusal(guard.busy);
            break;
          }
          try {
            result = await writeFile(parsed.data, toolCtx);
          } finally {
            guard.release();
          }
          break;
        }
        case "edit": {
          const parsed = editFileSchema.safeParse(call.args);
          if (!parsed.success) {
            result = invalidArgs(call.tool, parsed.error);
            break;
          }
          const guard = this.busy.beginCall(parsed.data.lockId);
          if (!guard.matching && guard.busy) {
            result = busyRefusal(guard.busy);
            break;
          }
          try {
            result = await editFile(parsed.data, toolCtx);
          } finally {
            guard.release();
          }
          break;
        }
        case "ls": {
          const parsed = listDirectorySchema.safeParse(call.args);
          if (!parsed.success) {
            result = invalidArgs(call.tool, parsed.error);
            break;
          }
          result = await listDirectory(parsed.data, toolCtx);
          break;
        }
        case "find": {
          const parsed = findPathsSchema.safeParse(call.args);
          if (!parsed.success) {
            result = invalidArgs(call.tool, parsed.error);
            break;
          }
          result = await startFind(parsed.data, toolCtx);
          break;
        }
        case "grep": {
          const parsed = grepFilesSchema.safeParse(call.args);
          if (!parsed.success) {
            result = invalidArgs(call.tool, parsed.error);
            break;
          }
          result = await startGrep(parsed.data, toolCtx);
          break;
        }
        case "get_more_results": {
          const parsed = getMoreResultsArgsSchema.safeParse(call.args);
          if (!parsed.success) {
            result = invalidArgs(call.tool, parsed.error);
            break;
          }
          result = getMoreResults(parsed.data.sessionId, parsed.data.length);
          break;
        }
        case "stop_search": {
          const parsed = stopSearchArgsSchema.safeParse(call.args);
          if (!parsed.success) {
            result = invalidArgs(call.tool, parsed.error);
            break;
          }
          result = stopSearch(parsed.data.sessionId);
          break;
        }
        case "start_process": {
          const parsed = startProcessSchema.safeParse(call.args);
          if (!parsed.success) {
            result = invalidArgs(call.tool, parsed.error);
            break;
          }
          const guard = this.busy.beginCall(parsed.data.lockId);
          try {
            result = await startProcess(parsed.data, toolCtx, controller.signal);
          } finally {
            guard.release();
          }
          if (!guard.matching && guard.busy) {
            result = prependWarning(result, busyWarning(guard.busy));
          }
          break;
        }
        case "read_process": {
          const parsed = readProcessSchema.safeParse(call.args);
          if (!parsed.success) {
            result = invalidArgs(call.tool, parsed.error);
            break;
          }
          // Never blocked or warned; passing the lockId keeps the busy sign alive
          // while a long job is only being watched.
          const guard = this.busy.beginCall(parsed.data.lockId);
          try {
            result = await readProcess(parsed.data);
          } finally {
            guard.release();
          }
          break;
        }
        case "send_input": {
          const parsed = sendInputSchema.safeParse(call.args);
          if (!parsed.success) {
            result = invalidArgs(call.tool, parsed.error);
            break;
          }
          const guard = this.busy.beginCall(parsed.data.lockId);
          try {
            result = sendInput(parsed.data, toolCtx);
          } finally {
            guard.release();
          }
          if (!guard.matching && guard.busy) {
            result = prependWarning(result, busyWarning(guard.busy));
          }
          break;
        }
        case "stop_process": {
          const parsed = stopProcessSchema.safeParse(call.args);
          if (!parsed.success) {
            result = invalidArgs(call.tool, parsed.error);
            break;
          }
          const guard = this.busy.beginCall(parsed.data.lockId);
          try {
            result = await stopProcess(parsed.data);
          } finally {
            guard.release();
          }
          if (!guard.matching && guard.busy) {
            result = prependWarning(result, busyWarning(guard.busy));
          }
          break;
        }
        case "list_sessions": {
          const parsed = listSessionsSchema.safeParse(call.args);
          if (!parsed.success) {
            result = invalidArgs(call.tool, parsed.error);
            break;
          }
          result = listSessions();
          break;
        }
        case "get_config": {
          const parsed = getConfigSchema.safeParse(call.args);
          if (!parsed.success) {
            result = invalidArgs(call.tool, parsed.error);
            break;
          }
          result = textToolResult(describePolicy(this.policy));
          break;
        }
        case "start_work": {
          const parsed = startWorkSchema.safeParse(call.args);
          if (!parsed.success) {
            result = invalidArgs(call.tool, parsed.error);
            break;
          }
          const started = this.busy.startWork(parsed.data.note);
          if (!started.ok) {
            result = textToolResult(started.error, true);
          } else {
            result = textToolResult(`Marked busy: "${started.note}"\nlockId: ${started.lockId}`);
            // Never leak lockId into TUI, plain logs, or audit history.
            eventResultOverride = textToolResult(`Marked busy: "${started.note}"`);
          }
          break;
        }
        case "finish_work": {
          const parsed = finishWorkSchema.safeParse(call.args);
          if (!parsed.success) {
            result = invalidArgs(call.tool, parsed.error);
            break;
          }
          const finished = this.busy.finishWork(parsed.data.lockId, parsed.data.force);
          result = finished.ok
            ? textToolResult(finished.message)
            : textToolResult(finished.error, true);
          break;
        }
        case "history": {
          const parsed = historySchema.safeParse(call.args);
          if (!parsed.success) {
            result = invalidArgs(call.tool, parsed.error);
            break;
          }
          const limit = parsed.data.limit ?? DEFAULT_HISTORY_LIMIT;
          const records = readPortalHistory(
            this.portalId,
            limit,
            this.options.auditFilePath ?? auditLogPath()
          );
          const busySnap = this.busy.getSnapshot();
          const lines: string[] = [
            busySnap
              ? `Busy: "${busySnap.note}" (started ${busySnap.ago} ago)`
              : "Busy: none",
          ];
          if (records.length === 0) {
            lines.push("No recent history for this portal.");
          } else {
            lines.push(`Recent history (${records.length}):`);
            for (const rec of records) {
              const summary = rec.summary ? ` ${rec.summary}` : "";
              lines.push(`${rec.timestamp} [${rec.status}] ${rec.tool} (${rec.durationMs}ms)${summary}`);
            }
          }
          result = textToolResult(lines.join("\n"));
          break;
        }
        default:
          result = textToolResult(
            `Unknown tool: ${call.tool}. This daemon supports: ${LOCAL_TOOLS.join(", ")}.`,
            true
          );
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    } finally {
      stopLiveOutput?.();
      this.pending.delete(call.id);
      this.pendingTools.delete(call.id);
      this.cancelReasons.delete(call.id);
    }

    if (failure !== undefined) {
      this.events.emit("tool:end", {
        callId: call.id,
        status: "error",
        durationMs: Date.now() - startedAt,
        resultPreview: previewText(failure),
        ...(failure.length > 0 ? { output: eventOutput(failure, call.tool) } : {}),
      });
      this.send(ws, { type: "result", id: call.id, ok: false, error: failure } satisfies ResultMessage);
      return;
    }
    if (result === undefined) return;
    this.rememberSession(call.id, call.tool, result);
    this.emitToolEnd(call.id, call.tool, startedAt, eventResultOverride ?? result, capturedDiff);
    this.send(ws, { type: "result", id: call.id, ok: true, result } satisfies ResultMessage);
  }

  private emitToolEnd(
    callId: string,
    tool: string,
    startedAt: number,
    result: DeviceToolResult,
    diff?: string
  ): void {
    const text = resultText(result);
    const status = classifyResult(result, text);
    const exit = exitMetadataFor(tool, text);
    this.events.emit("tool:end", {
      callId,
      status,
      durationMs: Date.now() - startedAt,
      resultPreview: previewText(text),
      ...(diff !== undefined ? { diff } : {}),
      ...(text.length > 0 ? { output: eventOutput(text, tool) } : {}),
      ...exit,
    });
  }

  private rememberSession(callId: string, tool: string, result: DeviceToolResult): void {
    if (result.isError) return;
    const text = resultText(result);
    const match =
      tool === EXEC_TOOL_NAME
        ? /sessionId=([A-Za-z0-9_-]+)/.exec(text)
        : tool === "start_process"
          ? /Started process session ([A-Za-z0-9_-]+)/.exec(text)
          : null;
    const sessionId = match?.[1];
    if (sessionId === undefined) return;
    this.callSessions.set(callId, sessionId);
    if (this.callSessions.size > 200) {
      const oldest = this.callSessions.keys().next().value;
      if (oldest !== undefined) this.callSessions.delete(oldest);
    }
  }

  private send(ws: WebSocket, message: DeviceToServerMessage | ServerToDeviceMessage): boolean {
    if (ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  private abortPending(message: string): void {
    for (const [id, controller] of this.pending) {
      this.cancelReasons.set(id, message);
      controller.abort();
    }
    this.pending.clear();
  }

  private nextBackoff(): number {
    const base = Math.min(this.options.reconnectMaxMs, this.options.reconnectBaseMs * 2 ** this.reconnectAttempt);
    this.reconnectAttempt = Math.min(this.reconnectAttempt + 1, 6);
    return Math.round(base * (0.8 + Math.random() * 0.4));
  }

  private sleep(ms: number): Promise<void> {
    if (this.stopped) return Promise.resolve();
    return new Promise((resolve) => {
      this.sleepResolve = resolve;
      this.sleepTimer = setTimeout(() => {
        this.sleepTimer = null;
        this.sleepResolve = null;
        resolve();
      }, ms);
    });
  }
}
