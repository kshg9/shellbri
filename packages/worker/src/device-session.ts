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

const LEGACY_SLOT_KEY = "legacy";

function slotKeyFor(portalId: string | null): string {
  return portalId ? `portal:${portalId}` : LEGACY_SLOT_KEY;
}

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

export interface ConnectedPortalInfo {
  id: string;
  name: string;
  workspaceRoot: string;
  platform: string;
  arch: string;
}

export interface DeviceStatus {
  online: boolean;
  lastSeenAt: string | null;
  /** Legacy daemon info, or first connected portal info for backward compatibility. */
  device: ConnectedDeviceInfo | null;
  /** Legacy (non-portal) daemon info, or null if none is connected. */
  legacy: ConnectedDeviceInfo | null;
  /** Currently connected portals, built from open WebSockets in this DO. */
  portals: ConnectedPortalInfo[];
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

interface PortalSlot {
  key: string;
  portalId: string | null;
  portalName: string | null;
  socket: WebSocket;
  device: HelloMessage | null;
  pending: Map<string, CallEntry>;
  queue: CallEntry[];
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

function toConnectedDeviceInfo(device: HelloMessage): ConnectedDeviceInfo {
  return {
    name: device.name,
    platform: device.platform,
    arch: device.arch,
    workspaceRoots: device.workspaceRoots,
  };
}

/**
 * One Durable Object per device id. It accepts WebSockets for every connected
 * portal on that device (tagged with `portal:<portalId>`) as well as older
 * daemons that send no portal id (tagged `legacy`).
 *
 * The portal list is built directly from the open sockets in this DO; nothing
 * about portals is stored in D1. Each portal has its own active call limit,
 * bounded FIFO queue, newest-wins reconnect replacement, and disconnect
 * isolation. Revoking the device closes every open socket.
 */
export class DeviceSession extends DurableObject<Env> {
  private deviceId: string | null = null;
  private lastSeenAt: string | null = null;
  private readonly slots = new Map<string, PortalSlot>();
  private readonly socketToKey = new Map<WebSocket, string>();
  private readonly callToKey = new Map<string, string>();
  private readonly cancelled = new Map<string, CancelledTombstone>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Let Cloudflare's edge answer daemon keepalive pings without waking the DO.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this.rebuildSlotsFromWebSockets();
  }

  /** Rebuild per-portal socket state after Durable Object hibernation. */
  private rebuildSlotsFromWebSockets(): void {
    this.slots.clear();
    this.socketToKey.clear();
    for (const ws of this.ctx.getWebSockets()) {
      const attachment = ws.deserializeAttachment() as SocketAttachment | null;
      if (!attachment) continue;
      if (attachment.deviceId) this.deviceId = attachment.deviceId;
      const portalId = attachment.portalId ?? null;
      const key = slotKeyFor(portalId);
      const existing = this.slots.get(key);
      if (existing) {
        this.socketToKey.delete(existing.socket);
        try {
          existing.socket.close(CLOSE_REPLACED, "Replaced by a newer connection");
        } catch {
          // Already closed.
        }
      }
      const slot: PortalSlot = {
        key,
        portalId,
        portalName: attachment.portalName ?? null,
        socket: ws,
        device: attachment.device ?? null,
        pending: new Map(),
        queue: [],
      };
      this.slots.set(key, slot);
      this.socketToKey.set(ws, key);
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

    const key = slotKeyFor(portalId);
    // Newest socket wins for this portal only; other portals stay connected.
    const existing = this.slots.get(key);
    if (existing) {
      this.closeSlot(existing, CLOSE_REPLACED, "Replaced by a newer connection", "Device reconnected.");
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server, [key]);
    server.serializeAttachment({
      deviceId,
      portalId,
      portalName,
      device: null,
    } satisfies SocketAttachment);

    const slot: PortalSlot = {
      key,
      portalId,
      portalName,
      socket: server,
      device: null,
      pending: new Map(),
      queue: [],
    };
    this.slots.set(key, slot);
    this.socketToKey.set(server, key);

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

  /** Live connection state built from open WebSockets, used by the console and MCP tools. */
  async status(): Promise<DeviceStatus> {
    this.pruneStaleSockets();
    const portals: ConnectedPortalInfo[] = [];
    let legacy: ConnectedDeviceInfo | null = null;
    let firstConnected: ConnectedDeviceInfo | null = null;

    for (const slot of this.slots.values()) {
      if (!slot.device) continue;
      if (firstConnected === null) firstConnected = toConnectedDeviceInfo(slot.device);
      if (slot.portalId === null) {
        legacy = toConnectedDeviceInfo(slot.device);
      } else {
        portals.push({
          id: slot.portalId,
          name: slot.portalName ?? slot.portalId,
          workspaceRoot: slot.device.workspaceRoots[0] ?? "",
          platform: slot.device.platform,
          arch: slot.device.arch,
        });
      }
    }

    const stored = await this.ctx.storage.get<string>("lastSeenAt");
    return {
      online: legacy !== null || portals.length > 0,
      lastSeenAt: stored ?? this.lastSeenAt,
      device: legacy ?? firstConnected,
      legacy,
      portals,
    };
  }

  /** Forward a tool call to a specific portal (or legacy daemon) and wait for its result. */
  async callTool(
    tool: string,
    args: unknown,
    timeoutMs: number,
    requestedId?: string,
    portalId?: string | null
  ): Promise<CallToolResult> {
    this.pruneStaleSockets();
    const key = slotKeyFor(portalId ?? null);
    const slot = this.slots.get(key);
    if (!slot || !slot.device) {
      return { ok: false, error: "Device is offline. Start the daemon on it, then try again." };
    }

    const id = requestedId ?? crypto.randomUUID();
    const tombstone = this.takeTombstone(id);
    if (tombstone !== undefined) return cancelledResult(tombstone.reason);
    if (this.callToKey.has(id)) {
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

      if (slot.pending.size < MAX_ACTIVE_CALLS && slot.queue.length === 0) {
        this.activate(slot, entry, deadlineMs);
        return;
      }
      if (slot.queue.length >= MAX_QUEUED_CALLS) {
        resolve({ ok: false, error: "Device is busy with too many pending calls." });
        return;
      }

      const queueWaitMs = Math.min(deadlineMs, MAX_QUEUE_WAIT_MS);
      entry.timer = setTimeout(() => {
        const index = slot.queue.indexOf(entry);
        if (index === -1) return;
        slot.queue.splice(index, 1);
        this.callToKey.delete(entry.id);
        entry.timer = null;
        resolve({
          ok: false,
          error: `Device is busy; timed out after ${Math.round(queueWaitMs / 1000)}s waiting for a free call slot.`,
        });
      }, queueWaitMs);
      this.callToKey.set(entry.id, slot.key);
      slot.queue.push(entry);
    });
  }

  /**
   * Cancel a queued or active call. Returns true if a call was waiting or
   * running; a tombstone is recorded for unknown ids so a cancel that races
   * ahead of callTool registration still prevents orphaned work.
   */
  async cancelCall(id: string, reason: string): Promise<boolean> {
    const key = this.callToKey.get(id);
    const slot = key !== undefined ? this.slots.get(key) : undefined;
    if (slot) {
      const pending = slot.pending.get(id);
      if (pending !== undefined) {
        slot.pending.delete(id);
        this.callToKey.delete(id);
        if (pending.timer !== null) clearTimeout(pending.timer);
        pending.resolve(cancelledResult(reason));
        this.send(slot, { type: "cancel", id, reason });
        this.pumpQueue(slot);
        return true;
      }

      const index = slot.queue.findIndex((entry) => entry.id === id);
      if (index !== -1) {
        const [entry] = slot.queue.splice(index, 1);
        this.callToKey.delete(id);
        if (entry !== undefined) {
          if (entry.timer !== null) clearTimeout(entry.timer);
          entry.resolve(cancelledResult(reason));
        }
        // Queued calls were never sent to the device, so no cancel frame is needed.
        return true;
      }
    }

    this.recordTombstone(id, reason);
    return false;
  }

  /** Close every open socket on this device because the credential was revoked. */
  async revoke(): Promise<void> {
    const allSlots = Array.from(this.slots.values());
    for (const slot of allSlots) {
      this.closeSlot(slot, CLOSE_REVOKED, "Device was revoked", "Device was revoked.");
    }
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(CLOSE_REVOKED, "Device was revoked");
      } catch {
        // Already closed.
      }
    }
  }

  private activate(slot: PortalSlot, entry: CallEntry, deadlineMs: number): void {
    const timer = setTimeout(() => {
      const current = slot.pending.get(entry.id);
      if (current === undefined) return;
      slot.pending.delete(entry.id);
      this.callToKey.delete(entry.id);
      current.timer = null;
      this.send(slot, { type: "cancel", id: entry.id, reason: "timeout" });
      entry.resolve(timedOutResult(entry.timeoutMs));
      this.pumpQueue(slot);
    }, deadlineMs + CALL_TIMEOUT_GRACE_MS);
    entry.timer = timer;
    slot.pending.set(entry.id, entry);
    this.callToKey.set(entry.id, slot.key);

    const sent = this.send(slot, {
      type: "call",
      id: entry.id,
      tool: entry.tool,
      args: entry.args,
      deadlineMs,
    });
    if (!sent) {
      slot.pending.delete(entry.id);
      this.callToKey.delete(entry.id);
      clearTimeout(timer);
      entry.timer = null;
      entry.resolve({ ok: false, error: "Device disconnected." });
      this.pumpQueue(slot);
    }
  }

  private pumpQueue(slot: PortalSlot): void {
    while (
      this.slots.get(slot.key) === slot &&
      slot.pending.size < MAX_ACTIVE_CALLS &&
      slot.queue.length > 0 &&
      slot.device !== null
    ) {
      const next = slot.queue.shift()!;
      if (next.timer !== null) clearTimeout(next.timer);
      next.timer = null;

      const remainingMs = next.deadlineAt - Date.now();
      if (remainingMs <= 100) {
        this.callToKey.delete(next.id);
        next.resolve(timedOutResult(next.timeoutMs));
        continue;
      }
      this.activate(slot, next, remainingMs);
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
    const key = this.socketToKey.get(socket);
    const slot = key !== undefined ? this.slots.get(key) : undefined;
    if (!slot || slot.socket !== socket) return;

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      this.closeSlot(slot, CLOSE_PROTOCOL_ERROR, "Invalid JSON");
      return;
    }
    const parsed = deviceToServerMessageSchema.safeParse(json);
    if (!parsed.success) {
      this.closeSlot(slot, CLOSE_PROTOCOL_ERROR, "Invalid message");
      return;
    }

    const message = parsed.data;
    switch (message.type) {
      case "hello": {
        if (slot.device) return; // Duplicate hello after a welcome; ignore.
        if (message.protocolVersion !== PROTOCOL_VERSION) {
          this.closeSlot(slot, CLOSE_PROTOCOL_ERROR, "Unsupported protocol version");
          return;
        }
        if (this.deviceId !== null && message.deviceId !== this.deviceId) {
          this.closeSlot(slot, CLOSE_PROTOCOL_ERROR, "Device id mismatch");
          return;
        }
        if (slot.portalId !== null && message.portalId !== slot.portalId) {
          this.closeSlot(slot, CLOSE_PROTOCOL_ERROR, "Portal id mismatch");
          return;
        }
        if (slot.portalId === null && message.portalId !== undefined) {
          this.closeSlot(slot, CLOSE_PROTOCOL_ERROR, "Unexpected portal id");
          return;
        }
        const resolvedPortalName = message.portalName ?? slot.portalName;
        slot.portalName = resolvedPortalName;
        slot.device = message;
        socket.serializeAttachment({
          deviceId: this.deviceId ?? message.deviceId,
          portalId: slot.portalId,
          portalName: resolvedPortalName,
          device: message,
        } satisfies SocketAttachment);
        const now = new Date().toISOString();
        this.lastSeenAt = now;
        try {
          await this.recordSeen(now);
        } catch {
          // Best-effort D1 update; never fail the handshake.
        }
        this.send(slot, {
          type: "welcome",
          protocolVersion: PROTOCOL_VERSION,
          serverTime: now,
        });
        return;
      }
      case "pong":
        return;
      case "result":
        this.onResult(slot, message);
        return;
    }
  }

  private onResult(slot: PortalSlot, message: ResultMessage): void {
    const pending = slot.pending.get(message.id);
    if (!pending) return;
    slot.pending.delete(message.id);
    this.callToKey.delete(message.id);
    if (pending.timer !== null) clearTimeout(pending.timer);
    if (message.ok && message.result) {
      pending.resolve({ ok: true, result: message.result });
    } else {
      pending.resolve({ ok: false, error: message.error ?? "Device returned an error." });
    }
    this.pumpQueue(slot);
  }

  private pruneStaleSockets(): void {
    const now = Date.now();
    for (const slot of Array.from(this.slots.values())) {
      const lastPing = this.ctx.getWebSocketAutoResponseTimestamp(slot.socket);
      // Leave sockets with no auto-response timestamp alone so older daemons
      // that do not send client pings continue to work.
      if (lastPing === null) continue;
      if (now - lastPing.getTime() > HEARTBEAT_STALE_MS) {
        this.closeSlot(
          slot,
          CLOSE_HEARTBEAT_TIMEOUT,
          "Heartbeat timeout",
          "Device heartbeat timed out."
        );
      }
    }
  }

  private onClose(socket: WebSocket, reason: string): void {
    const key = this.socketToKey.get(socket);
    if (key === undefined) return;
    this.socketToKey.delete(socket);
    const slot = this.slots.get(key);
    if (!slot || slot.socket !== socket) return;
    this.slots.delete(key);
    const now = new Date().toISOString();
    this.lastSeenAt = now;
    this.ctx.waitUntil(this.recordSeen(now).catch(() => {}));
    this.failSlotPending(slot, reason ? `Device disconnected: ${reason}` : "Device disconnected.");
  }

  private closeSlot(
    slot: PortalSlot,
    code: number,
    reason: string,
    pendingError = "Device disconnected."
  ): void {
    if (this.slots.get(slot.key) === slot) {
      this.slots.delete(slot.key);
    }
    this.socketToKey.delete(slot.socket);
    try {
      slot.socket.close(code, reason);
    } catch {
      // Already closed; the close event is ignored because the slot is removed.
    }
    const now = new Date().toISOString();
    this.lastSeenAt = now;
    this.ctx.waitUntil(this.recordSeen(now).catch(() => {}));
    this.failSlotPending(slot, pendingError);
  }

  private send(slot: PortalSlot, message: ServerToDeviceMessage): boolean {
    if (this.slots.get(slot.key) !== slot) return false;
    try {
      slot.socket.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  private failSlotPending(slot: PortalSlot, message: string): void {
    for (const pending of slot.pending.values()) {
      if (pending.timer !== null) clearTimeout(pending.timer);
      pending.timer = null;
      this.callToKey.delete(pending.id);
      pending.resolve({ ok: false, error: message });
    }
    slot.pending.clear();
    for (const queued of slot.queue) {
      if (queued.timer !== null) clearTimeout(queued.timer);
      queued.timer = null;
      this.callToKey.delete(queued.id);
      queued.resolve({ ok: false, error: message });
    }
    slot.queue.length = 0;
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
