import { DurableObject } from "cloudflare:workers";
import {
  CLOSE_HEARTBEAT_TIMEOUT,
  CLOSE_PROTOCOL_ERROR,
  CLOSE_REPLACED,
  CLOSE_REVOKED,
  PROTOCOL_VERSION,
  deviceToServerMessageSchema,
  type DeviceToolResult,
  type HelloMessage,
  type ResultMessage,
  type ServerToDeviceMessage,
} from "@shellbri/protocol";

const HEARTBEAT_INTERVAL_MS = 25_000;
const HEARTBEAT_TIMEOUT_MS = 10_000;
const MAX_PENDING_CALLS = 16;
const CALL_TIMEOUT_GRACE_MS = 5_000;

export interface ConnectedDeviceInfo {
  name: string;
  platform: string;
  arch: string;
  workspaceRoots: string[];
}

export interface DeviceStatus {
  online: boolean;
  lastSeenAt: string | null;
  device: ConnectedDeviceInfo | null;
}

/** Result of forwarding a tool call; errors are values, never RPC rejections. */
export type CallToolResult =
  | { ok: true; result: DeviceToolResult }
  | { ok: false; error: string };

interface PendingCall {
  resolve: (value: CallToolResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

function decodeMessage(data: string | ArrayBuffer): string {
  return typeof data === "string" ? data : new TextDecoder().decode(data);
}

/**
 * One Durable Object per device id. It owns the single live device WebSocket,
 * tracks online/offline status, forwards tool calls to the device, and fails
 * pending calls promptly when the device disconnects or is revoked.
 *
 * A second connection for the same device replaces the old one (newest wins),
 * which makes reconnect after a network partition reliable: a stale socket
 * cannot block the daemon from coming back.
 */
export class DeviceSession extends DurableObject<Env> {
  private socket: WebSocket | null = null;
  private device: HelloMessage | null = null;
  private deviceId: string | null = null;
  private lastSeenAt: string | null = null;
  private readonly pending = new Map<string, PendingCall>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  private pingId: string | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
  }

  /** Upgrade a device WebSocket. Only reachable after Worker-side auth. */
  override async fetch(request: Request): Promise<Response> {
    const upgrade = request.headers.get("Upgrade");
    if (request.method !== "GET" || !upgrade || upgrade.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket upgrade request.\n", { status: 426 });
    }

    const deviceId = request.headers.get("X-Shellbri-Device-Id");
    if (!deviceId) {
      return new Response("Missing device id.\n", { status: 400 });
    }
    this.deviceId = deviceId;

    // Newest socket wins: close any previous connection before accepting.
    if (this.socket) {
      this.closeSocket(CLOSE_REPLACED, "Replaced by a newer connection", "Device reconnected.");
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();
    this.socket = server;

    server.addEventListener("message", (event) => {
      void this.onMessage(server, decodeMessage(event.data));
    });
    server.addEventListener("close", (event) => {
      this.onClose(server, event.reason);
    });
    server.addEventListener("error", () => {
      this.onClose(server, "socket error");
    });

    return new Response(null, { status: 101, webSocket: client });
  }

  /** Live connection state, used by the console and the MCP tools. */
  async status(): Promise<DeviceStatus> {
    const online = this.socket !== null && this.device !== null;
    const stored = await this.ctx.storage.get<string>("lastSeenAt");
    return {
      online,
      lastSeenAt: stored ?? this.lastSeenAt,
      device: this.device
        ? {
            name: this.device.name,
            platform: this.device.platform,
            arch: this.device.arch,
            workspaceRoots: this.device.workspaceRoots,
          }
        : null,
    };
  }

  /** Forward a tool call to the device and wait for its result. */
  async callTool(tool: string, args: unknown, timeoutMs: number): Promise<CallToolResult> {
    if (!this.socket || !this.device) {
      return { ok: false, error: "Device is offline. Start the daemon on it, then try again." };
    }
    if (this.pending.size >= MAX_PENDING_CALLS) {
      return { ok: false, error: "Device is busy with too many pending calls." };
    }

    const id = crypto.randomUUID();
    const deadlineMs = Math.max(100, Math.min(timeoutMs, 10 * 60_000));

    const call = new Promise<CallToolResult>((resolve) => {
      const timer = setTimeout(() => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        this.send({ type: "cancel", id, reason: "timeout" });
        resolve({
          ok: false,
          error: `Timed out after ${Math.round(deadlineMs / 1000)}s waiting for the device.`,
        });
      }, deadlineMs + CALL_TIMEOUT_GRACE_MS);

      this.pending.set(id, { resolve, timer });
      const sent = this.send({ type: "call", id, tool, args, deadlineMs });
      if (!sent) {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve({ ok: false, error: "Device disconnected." });
      }
    });

    return call;
  }

  /** Close the device socket because the credential was revoked. */
  async revoke(): Promise<void> {
    this.closeSocket(CLOSE_REVOKED, "Device was revoked", "Device was revoked.");
  }

  private async onMessage(socket: WebSocket, text: string): Promise<void> {
    if (socket !== this.socket) return;

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      this.closeSocket(CLOSE_PROTOCOL_ERROR, "Invalid JSON");
      return;
    }
    const parsed = deviceToServerMessageSchema.safeParse(json);
    if (!parsed.success) {
      this.closeSocket(CLOSE_PROTOCOL_ERROR, "Invalid message");
      return;
    }

    const message = parsed.data;
    switch (message.type) {
      case "hello": {
        if (this.device) return; // Duplicate hello after a welcome; ignore.
        if (message.protocolVersion !== PROTOCOL_VERSION) {
          this.closeSocket(CLOSE_PROTOCOL_ERROR, "Unsupported protocol version");
          return;
        }
        if (this.deviceId !== null && message.deviceId !== this.deviceId) {
          this.closeSocket(CLOSE_PROTOCOL_ERROR, "Device id mismatch");
          return;
        }
        this.device = message;
        const now = new Date().toISOString();
        this.lastSeenAt = now;
        void this.recordSeen(now).catch(() => {});
        this.send({
          type: "welcome",
          protocolVersion: PROTOCOL_VERSION,
          serverTime: now,
        });
        this.startHeartbeat();
        return;
      }
      case "pong":
        if (this.pingId !== null && message.id === this.pingId) {
          this.pingId = null;
          if (this.pongTimer !== null) {
            clearTimeout(this.pongTimer);
            this.pongTimer = null;
          }
        }
        return;
      case "result":
        this.onResult(message);
        return;
    }
  }

  private onResult(message: ResultMessage): void {
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.ok && message.result) {
      pending.resolve({ ok: true, result: message.result });
    } else {
      pending.resolve({ ok: false, error: message.error ?? "Device returned an error." });
    }
  }

  private onClose(socket: WebSocket, reason: string): void {
    if (socket !== this.socket) return;
    this.socket = null;
    this.device = null;
    this.stopHeartbeat();
    const now = new Date().toISOString();
    this.lastSeenAt = now;
    void this.recordSeen(now).catch(() => {});
    this.failPending(reason ? `Device disconnected: ${reason}` : "Device disconnected.");
  }

  private closeSocket(code: number, reason: string, pendingError = "Device disconnected."): void {
    const socket = this.socket;
    this.socket = null;
    this.device = null;
    this.stopHeartbeat();
    if (socket) {
      try {
        socket.close(code, reason);
      } catch {
        // Already closed; the close event is ignored because this.socket is null.
      }
    }
    const now = new Date().toISOString();
    this.lastSeenAt = now;
    void this.recordSeen(now).catch(() => {});
    this.failPending(pendingError);
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (!this.socket || this.pingId !== null) return;
      const id = crypto.randomUUID();
      this.pingId = id;
      if (!this.send({ type: "ping", id })) {
        this.closeSocket(CLOSE_HEARTBEAT_TIMEOUT, "Heartbeat timeout");
        return;
      }
      this.pongTimer = setTimeout(() => {
        if (this.pingId === id) {
          this.closeSocket(CLOSE_HEARTBEAT_TIMEOUT, "Heartbeat timeout");
        }
      }, HEARTBEAT_TIMEOUT_MS);
    }, HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pongTimer !== null) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
    this.pingId = null;
  }

  private send(message: ServerToDeviceMessage): boolean {
    if (!this.socket) return false;
    try {
      this.socket.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  private failPending(message: string): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error: message });
    }
    this.pending.clear();
  }

  private async recordSeen(iso: string): Promise<void> {
    await this.ctx.storage.put("lastSeenAt", iso);
    if (this.deviceId) {
      await this.env.DB.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?")
        .bind(iso, this.deviceId)
        .run();
    }
  }
}
