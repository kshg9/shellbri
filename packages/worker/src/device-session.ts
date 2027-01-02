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

const HEARTBEAT_STALE_MS = 75_000;
const MAX_ACTIVE_CALLS = 32;
const MAX_QUEUED_CALLS = 64;
const MAX_QUEUE_WAIT_MS = 15_000;
const CALL_TIMEOUT_GRACE_MS = 5_000;
const MAX_CANCELLED_TOMBSTONES = 256;
const CANCELLED_TOMBSTONE_TTL_MS = 60_000;

interface SocketAttachment {
  deviceId: string;
  portalId: string | null;
  portalName: string | null;
  device: HelloMessage | null;
}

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

interface CallEntry {
  id: string;
  tool: string;
  args: unknown;
  /** Original timeout budget from acceptance, used in timeout messages. */
  timeoutMs: number;
  /** Absolute deadline; queued calls propagate only the remaining budget. */
  deadlineAt: number;
  resolve: (value: CallToolResult) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

interface CancelledTombstone {
  reason: string;
  at: number;
}

function decodeMessage(data: string | ArrayBuffer): string {
  return typeof data === "string" ? data : new TextDecoder().decode(data);
}

function cancelledResult(reason: string): CallToolResult {
  return { ok: false, error: `Cancelled: ${reason}` };
}

function timedOutResult(timeoutMs: number): CallToolResult {
  return {
    ok: false,
    error: `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for the device.`,
  };
}

/**
 * One Durable Object per device id. It owns the single live device WebSocket,
 * tracks online/offline status, forwards tool calls to the device, and fails
 * pending calls promptly when the device disconnects or is revoked.
 *
 * Calls are multiplexed over the socket: up to MAX_ACTIVE_CALLS run at once
 * and additional calls wait in a bounded FIFO queue. Deadlines start when the
 * call is accepted, and queued calls forward only their remaining budget when
 * promoted. A second connection for the same device replaces the old one
 * (newest wins), which makes reconnect after a network partition reliable: a
 * stale socket cannot block the daemon from coming back.
 */
export class DeviceSession extends DurableObject<Env> {
  private socket: WebSocket | null = null;
  private device: HelloMessage | null = null;
  private deviceId: string | null = null;
  private portalId: string | null = null;
  private portalName: string | null = null;
  private lastSeenAt: string | null = null;
  private readonly pending = new Map<string, CallEntry>();
  private readonly queue: CallEntry[] = [];
  private readonly cancelled = new Map<string, CancelledTombstone>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Let Cloudflare's edge answer daemon keepalive pings without waking the DO.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    const sockets = this.ctx.getWebSockets();
    if (sockets.length > 0) {
      const live = sockets[sockets.length - 1]!;
      const attachment = live.deserializeAttachment() as SocketAttachment | null;
      this.socket = live;
      this.deviceId = attachment?.deviceId ?? null;
      this.portalId = attachment?.portalId ?? null;
      this.portalName = attachment?.portalName ?? null;
      this.device = attachment?.device ?? null;
    }
  }

  /** Upgrade a device WebSocket using the Hibernation API. Only reachable after Worker-side auth. */
  override async fetch(request: Request): Promise<Response> {
    const upgrade = request.headers.get("Upgrade");
    if (request.method !== "GET" || !upgrade || upgrade.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket upgrade request.\n", { status: 426 });
    }

    const deviceId = request.headers.get("X-Shellbri-Device-Id");
    if (!deviceId) {
      return new Response("Missing device id.\n", { status: 400 });
    }
    const rawPortalId = request.headers.get("X-Shellbri-Portal-Id");
    const rawPortalName = request.headers.get("X-Shellbri-Portal-Name");
    const portalId = rawPortalId ? rawPortalId.trim() : null;
    let portalName: string | null = null;
    if (rawPortalName) {
      try {
        portalName = decodeURIComponent(rawPortalName);
      } catch {
        portalName = rawPortalName;
      }
    }
    this.deviceId = deviceId;
    this.portalId = portalId;
    this.portalName = portalName;

    // Newest socket wins: close any previous connection before accepting.
    if (this.socket) {
      this.closeSocket(CLOSE_REPLACED, "Replaced by a newer connection", "Device reconnected.");
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      deviceId,
      portalId,
      portalName,
      device: null,
    } satisfies SocketAttachment);
    this.socket = server;

    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.onMessage(ws, decodeMessage(message));
  }

  override async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean
  ): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // Ignore invalid close codes or already-closed sockets.
    }
    this.onClose(ws, reason);
  }

  override async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    this.onClose(ws, "socket error");
  }

  /** Live connection state, used by the console and the MCP tools. */
  async status(): Promise<DeviceStatus> {
    this.pruneStaleSocket();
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
  async callTool(
    tool: string,
    args: unknown,
    timeoutMs: number,
    requestedId?: string
  ): Promise<CallToolResult> {
    this.pruneStaleSocket();
    if (!this.socket || !this.device) {
      return { ok: false, error: "Device is offline. Start the daemon on it, then try again." };
    }

    const id = requestedId ?? crypto.randomUUID();
    const tombstone = this.takeTombstone(id);
    if (tombstone !== undefined) return cancelledResult(tombstone.reason);
    if (this.pending.has(id) || this.queue.some((entry) => entry.id === id)) {
      return { ok: false, error: `Duplicate call id: ${id}` };
    }

    const deadlineMs = Math.max(100, Math.min(timeoutMs, 10 * 60_000));
    const now = Date.now();
    const deadlineAt = now + deadlineMs;

    return new Promise<CallToolResult>((resolve) => {
      const entry: CallEntry = {
        id,
        tool,
        args,
        timeoutMs: deadlineMs,
        deadlineAt,
        resolve,
        timer: null,
      };

      if (this.pending.size < MAX_ACTIVE_CALLS && this.queue.length === 0) {
        this.activate(entry, deadlineMs);
        return;
      }
      if (this.queue.length >= MAX_QUEUED_CALLS) {
        resolve({ ok: false, error: "Device is busy with too many pending calls." });
        return;
      }

      const queueWaitMs = Math.min(deadlineMs, MAX_QUEUE_WAIT_MS);
      entry.timer = setTimeout(() => {
        const index = this.queue.indexOf(entry);
        if (index === -1) return;
        this.queue.splice(index, 1);
        entry.timer = null;
        resolve({
          ok: false,
          error: `Device is busy; timed out after ${Math.round(queueWaitMs / 1000)}s waiting for a free call slot.`,
        });
      }, queueWaitMs);
      this.queue.push(entry);
    });
  }

  /**
   * Cancel a queued or active call. Returns true if a call was waiting or
   * running; a tombstone is recorded for unknown ids so a cancel that races
   * ahead of callTool registration still prevents orphaned work.
   */
  async cancelCall(id: string, reason: string): Promise<boolean> {
    const pending = this.pending.get(id);
    if (pending !== undefined) {
      this.pending.delete(id);
      if (pending.timer !== null) clearTimeout(pending.timer);
      pending.resolve(cancelledResult(reason));
      this.send({ type: "cancel", id, reason });
      this.pumpQueue();
      return true;
    }

    const index = this.queue.findIndex((entry) => entry.id === id);
    if (index !== -1) {
      const [entry] = this.queue.splice(index, 1);
      if (entry !== undefined) {
        if (entry.timer !== null) clearTimeout(entry.timer);
        entry.resolve(cancelledResult(reason));
      }
      // Queued calls were never sent to the device, so no cancel frame is needed.
      return true;
    }

    this.recordTombstone(id, reason);
    return false;
  }

  /** Close the device socket because the credential was revoked. */
  async revoke(): Promise<void> {
    this.closeSocket(CLOSE_REVOKED, "Device was revoked", "Device was revoked.");
  }

  private activate(entry: CallEntry, deadlineMs: number): void {
    const timer = setTimeout(() => {
      const current = this.pending.get(entry.id);
      if (current === undefined) return;
      this.pending.delete(entry.id);
      current.timer = null;
      this.send({ type: "cancel", id: entry.id, reason: "timeout" });
      entry.resolve(timedOutResult(entry.timeoutMs));
      this.pumpQueue();
    }, deadlineMs + CALL_TIMEOUT_GRACE_MS);
    entry.timer = timer;
    this.pending.set(entry.id, entry);

    const sent = this.send({
      type: "call",
      id: entry.id,
      tool: entry.tool,
      args: entry.args,
      deadlineMs,
    });
    if (!sent) {
      this.pending.delete(entry.id);
      clearTimeout(timer);
      entry.timer = null;
      entry.resolve({ ok: false, error: "Device disconnected." });
      this.pumpQueue();
    }
  }

  private pumpQueue(): void {
    while (
      this.pending.size < MAX_ACTIVE_CALLS &&
      this.queue.length > 0 &&
      this.socket !== null &&
      this.device !== null
    ) {
      const next = this.queue.shift()!;
      if (next.timer !== null) clearTimeout(next.timer);
      next.timer = null;

      const remainingMs = next.deadlineAt - Date.now();
      if (remainingMs <= 100) {
        next.resolve(timedOutResult(next.timeoutMs));
        continue;
      }
      this.activate(next, remainingMs);
    }
  }

  private recordTombstone(id: string, reason: string): void {
    const now = Date.now();
    for (const [key, tombstone] of this.cancelled) {
      if (now - tombstone.at <= CANCELLED_TOMBSTONE_TTL_MS) break;
      this.cancelled.delete(key);
    }
    while (this.cancelled.size >= MAX_CANCELLED_TOMBSTONES) {
      const oldest = this.cancelled.keys().next().value;
      if (oldest === undefined) break;
      this.cancelled.delete(oldest);
    }
    // Re-recording refreshes insertion order so TTL eviction stays oldest-first.
    this.cancelled.delete(id);
    this.cancelled.set(id, { reason, at: now });
  }

  private takeTombstone(id: string): CancelledTombstone | undefined {
    const tombstone = this.cancelled.get(id);
    if (tombstone === undefined) return undefined;
    this.cancelled.delete(id);
    if (Date.now() - tombstone.at > CANCELLED_TOMBSTONE_TTL_MS) return undefined;
    return tombstone;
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
        if (this.portalId !== null && message.portalId !== this.portalId) {
          this.closeSocket(CLOSE_PROTOCOL_ERROR, "Portal id mismatch");
          return;
        }
        if (this.portalId === null && message.portalId !== undefined) {
          this.closeSocket(CLOSE_PROTOCOL_ERROR, "Unexpected portal id");
          return;
        }
        const resolvedPortalName = message.portalName ?? this.portalName;
        this.portalName = resolvedPortalName;
        this.device = message;
        socket.serializeAttachment({
          deviceId: this.deviceId ?? message.deviceId,
          portalId: this.portalId,
          portalName: resolvedPortalName,
          device: message,
        } satisfies SocketAttachment);
        const now = new Date().toISOString();
        this.lastSeenAt = now;
        try {
          await this.recordHello(now, message.workspaceRoots[0] ?? "");
        } catch {
          // Best-effort D1 update; never fail the handshake.
        }
        this.send({
          type: "welcome",
          protocolVersion: PROTOCOL_VERSION,
          serverTime: now,
        });
        return;
      }
      case "pong":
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
    if (pending.timer !== null) clearTimeout(pending.timer);
    if (message.ok && message.result) {
      pending.resolve({ ok: true, result: message.result });
    } else {
      pending.resolve({ ok: false, error: message.error ?? "Device returned an error." });
    }
    this.pumpQueue();
  }

  private pruneStaleSocket(): void {
    if (!this.socket) return;
    const lastPing = this.ctx.getWebSocketAutoResponseTimestamp(this.socket);
    // Leave sockets with no auto-response timestamp alone so older daemons
    // that do not send client pings continue to work.
    if (lastPing === null) return;
    if (Date.now() - lastPing.getTime() > HEARTBEAT_STALE_MS) {
      this.closeSocket(
        CLOSE_HEARTBEAT_TIMEOUT,
        "Heartbeat timeout",
        "Device heartbeat timed out."
      );
    }
  }

  private onClose(socket: WebSocket, reason: string): void {
    if (socket !== this.socket) return;
    this.socket = null;
    this.device = null;
    const now = new Date().toISOString();
    this.lastSeenAt = now;
    void this.recordSeen(now).catch(() => {});
    this.failPending(reason ? `Device disconnected: ${reason}` : "Device disconnected.");
  }

  private closeSocket(code: number, reason: string, pendingError = "Device disconnected."): void {
    const socket = this.socket;
    this.socket = null;
    this.device = null;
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
      if (pending.timer !== null) clearTimeout(pending.timer);
      pending.timer = null;
      pending.resolve({ ok: false, error: message });
    }
    this.pending.clear();
    for (const queued of this.queue) {
      if (queued.timer !== null) clearTimeout(queued.timer);
      queued.timer = null;
      queued.resolve({ ok: false, error: message });
    }
    this.queue.length = 0;
  }

  private async recordHello(iso: string, workspaceRoot: string): Promise<void> {
    await this.recordSeen(iso);
    if (this.deviceId && this.portalId) {
      await this.env.DB.prepare(
        `INSERT INTO portals (device_id, portal_id, name, workspace_root, created_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (device_id, portal_id) DO UPDATE
           SET name = excluded.name,
               workspace_root = excluded.workspace_root,
               last_seen_at = excluded.last_seen_at`
      )
        .bind(
          this.deviceId,
          this.portalId,
          this.portalName ?? this.portalId,
          workspaceRoot,
          iso,
          iso
        )
        .run();
    }
  }

  private async recordSeen(iso: string): Promise<void> {
    await this.ctx.storage.put("lastSeenAt", iso);
    if (this.deviceId) {
      await this.env.DB.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?")
        .bind(iso, this.deviceId)
        .run();
      if (this.portalId) {
        await this.env.DB.prepare(
          "UPDATE portals SET last_seen_at = ? WHERE device_id = ? AND portal_id = ?"
        )
          .bind(iso, this.deviceId, this.portalId)
          .run();
      }
    }
  }
}
