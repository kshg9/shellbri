import {
  CLOSE_HEARTBEAT_TIMEOUT,
  CLOSE_PROTOCOL_ERROR,
  CLOSE_REPLACED,
  CLOSE_REVOKED,
  DEFAULT_EXEC_TIMEOUT_MS,
  EXEC_TOOL_NAME,
  PROTOCOL_VERSION,
  execArgsSchema,
  findPathsSchema,
  getConfigSchema,
  getMoreResultsArgsSchema,
  grepFilesSchema,
  listSessionsSchema,
  readProcessSchema,
  sendInputSchema,
  serverToDeviceMessageSchema,
  startProcessSchema,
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
import type { DeviceConfig } from "./config.js";
import { runExec } from "./exec.js";
import {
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
  killAllProcessSessions,
  listSessions,
  readProcess,
  sendInput,
  startProcess,
  stopProcess,
} from "./process-sessions.js";
import { buildPolicy, describePolicy, type Policy } from "./policy.js";
import type { DeviceToServerMessage } from "@shellbri/protocol";
import { z } from "zod";

const HANDSHAKE_TIMEOUT_MS = 15_000;

/** Tool names the daemon can execute locally. */
export const LOCAL_TOOLS = [
  EXEC_TOOL_NAME,
  "read",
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
] as const;
export type LocalToolName = (typeof LOCAL_TOOLS)[number];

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
  /** Base delay for the first reconnect; doubles up to reconnectMaxMs. */
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  debug?: boolean;
  cliVersion?: string;
  log?: (line: string) => void;
  errorLog?: (line: string) => void;
}

function wsUrl(origin: string): string {
  const url = new URL(origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/device/ws";
  url.search = "";
  url.hash = "";
  return url.toString();
}

/**
 * Keeps a paired device connected to the cloud: opens /device/ws with the saved
 * credential, answers heartbeats, runs tool calls, and reconnects with bounded
 * exponential backoff until stopped or the credential is revoked/replaced.
 */
export class DeviceDaemon {
  private readonly config: DeviceConfig;
  private readonly options: Required<DaemonOptions>;

  private socket: WebSocket | null = null;
  private stopped = false;
  private reconnectAttempt = 0;
  private connectedOnce = false;
  private readonly pending = new Map<string, AbortController>();
  private readonly cancelReasons = new Map<string, string>();
  private sleepTimer: NodeJS.Timeout | null = null;
  private sleepResolve: (() => void) | null = null;

  private readonly log: (line: string) => void;
  private readonly errorLog: (line: string) => void;
  private readonly debug: (line: string) => void;
  private readonly policy: Policy;

  constructor(config: DeviceConfig, options: DaemonOptions) {
    this.config = config;
    const defaultLog = (line: string): void => console.log(line);
    const defaultErrorLog = (line: string): void => console.error(line);
    this.options = {
      workspaceRoots: options.workspaceRoots,
      reconnectBaseMs: options.reconnectBaseMs ?? 1_000,
      reconnectMaxMs: options.reconnectMaxMs ?? 30_000,
      debug: options.debug ?? false,
      cliVersion: options.cliVersion ?? "0.1.0",
      log: options.log ?? defaultLog,
      errorLog: options.errorLog ?? defaultErrorLog,
    };
    this.policy = buildPolicy(this.options.workspaceRoots);
    this.log = this.options.log;
    this.errorLog = this.options.errorLog;
    this.debug = this.options.debug
      ? (line) => console.error(`[debug] ${line}`)
      : () => undefined;
  }

  private toolContext() {
    return {
      workspaceRoots: this.options.workspaceRoots,
      blockedPaths: this.policy.blockedPaths,
      blockedCommands: this.policy.blockedCommands,
    };
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.abortPending("Daemon stopped.");
    killAllProcessSessions();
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
    while (!this.stopped) {
      const outcome = await this.connectOnce();
      if (this.stopped) break;
      if (outcome.fatal) throw new FatalDaemonError(outcome.message);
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

      const ws = new WebSocket(wsUrl(this.config.origin), {
        headers: { Authorization: `Bearer ${this.config.credential}` },
        handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
        maxPayload: 32 * 1024 * 1024,
      });
      this.socket = ws;

      let settled = false;
      const settle = (outcome: { fatal: boolean; message: string }): void => {
        if (settled) return;
        settled = true;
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
          platform: this.config.platform,
          arch: process.arch,
          cliVersion: this.options.cliVersion ?? "0.1.0",
          workspaceRoots: this.options.workspaceRoots,
          capabilities: [...LOCAL_TOOLS],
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
            message: "Another daemon connected with this device credential. Stop the other process and try again.",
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

  private onMessage(ws: WebSocket, text: string): void {
    if (ws !== this.socket) return;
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
        this.cancelReasons.set(message.id, message.reason);
        this.pending.get(message.id)?.abort();
        return;
      }
    }
  }

  private async handleCall(ws: WebSocket, call: CallMessage): Promise<void> {
    const controller = new AbortController();
    this.pending.set(call.id, controller);
    try {
      let result: DeviceToolResult;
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
          const timeoutMs = Math.max(
            100,
            Math.min(parsed.data.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS, call.deadlineMs)
          );
          result = await runExec(
            { ...parsed.data, timeoutMs },
            {
              workspaceRoots: this.options.workspaceRoots,
              timeoutMs,
              signal: controller.signal,
              getCancelReason: () => this.cancelReasons.get(call.id),
              blockedCommands: this.policy.blockedCommands,
            }
          );
          break;
        }
        case "read": {
          const parsed = readFileSchema.safeParse(call.args);
          if (!parsed.success) {
            result = invalidArgs(call.tool, parsed.error);
            break;
          }
          result = await readFile(parsed.data, this.toolContext());
          break;
        }
        case "write": {
          const parsed = writeFileSchema.safeParse(call.args);
          if (!parsed.success) {
            result = invalidArgs(call.tool, parsed.error);
            break;
          }
          result = await writeFile(parsed.data, this.toolContext());
          break;
        }
        case "edit": {
          const parsed = editFileSchema.safeParse(call.args);
          if (!parsed.success) {
            result = invalidArgs(call.tool, parsed.error);
            break;
          }
          result = await editFile(parsed.data, this.toolContext());
          break;
        }
        case "ls": {
          const parsed = listDirectorySchema.safeParse(call.args);
          if (!parsed.success) {
            result = invalidArgs(call.tool, parsed.error);
            break;
          }
          result = await listDirectory(parsed.data, this.toolContext());
          break;
        }
        case "find": {
          const parsed = findPathsSchema.safeParse(call.args);
          if (!parsed.success) {
            result = invalidArgs(call.tool, parsed.error);
            break;
          }
          result = await startFind(parsed.data, this.toolContext());
          break;
        }
        case "grep": {
          const parsed = grepFilesSchema.safeParse(call.args);
          if (!parsed.success) {
            result = invalidArgs(call.tool, parsed.error);
            break;
          }
          result = await startGrep(parsed.data, this.toolContext());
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
          result = await startProcess(parsed.data, this.toolContext());
          break;
        }
        case "read_process": {
          const parsed = readProcessSchema.safeParse(call.args);
          if (!parsed.success) {
            result = invalidArgs(call.tool, parsed.error);
            break;
          }
          result = await readProcess(parsed.data);
          break;
        }
        case "send_input": {
          const parsed = sendInputSchema.safeParse(call.args);
          if (!parsed.success) {
            result = invalidArgs(call.tool, parsed.error);
            break;
          }
          result = sendInput(parsed.data);
          break;
        }
        case "stop_process": {
          const parsed = stopProcessSchema.safeParse(call.args);
          if (!parsed.success) {
            result = invalidArgs(call.tool, parsed.error);
            break;
          }
          result = await stopProcess(parsed.data);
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
        default:
          result = textToolResult(
            `Unknown tool: ${call.tool}. This daemon supports: ${LOCAL_TOOLS.join(", ")}.`,
            true
          );
      }
      this.send(ws, { type: "result", id: call.id, ok: true, result } satisfies ResultMessage);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.send(ws, { type: "result", id: call.id, ok: false, error: message } satisfies ResultMessage);
    } finally {
      this.pending.delete(call.id);
      this.cancelReasons.delete(call.id);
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
