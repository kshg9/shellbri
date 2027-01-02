import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { CLOSE_REPLACED, CLOSE_REVOKED, formatPortalSessionId } from "@shellbri/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer } from "../src/index";
import { sha256Hex } from "../src/crypto";
import { DeviceSession } from "../src/device-session";
import { createSession } from "../src/session";
import type { User } from "../src/users";

const BASE = "http://localhost:8787";

type Jar = Map<string, string>;

function getSetCookies(response: Response): string[] {
  const headers = response.headers as Headers & {
    getSetCookie?: () => string[];
    getAll?: (name: string) => string[];
  };
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
  if (typeof headers.getAll === "function") return headers.getAll("Set-Cookie");
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

function storeCookies(response: Response, jar: Jar): void {
  for (const cookie of getSetCookies(response)) {
    const [pair = ""] = cookie.split(";");
    const index = pair.indexOf("=");
    const name = pair.slice(0, index);
    const value = pair.slice(index + 1);
    if (!value || /Max-Age=0/i.test(cookie)) jar.delete(name);
    else jar.set(name, value);
  }
}

async function request(jar: Jar, pathOrUrl: string, init: RequestInit = {}): Promise<Response> {
  const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${BASE}${pathOrUrl}`;
  const headers = new Headers(init.headers);
  const cookies = Array.from(jar.entries())
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
  if (cookies) headers.set("Cookie", cookies);
  const response = await exports.default.fetch(url, { redirect: "manual", ...init, headers });
  storeCookies(response, jar);
  return response;
}

/** Test-side WebSocket that queues incoming frames so reads never race sends. */
class FakeDevice {
  private readonly queue: Array<Record<string, unknown>> = [];
  private readonly waiters: Array<(frame: Record<string, unknown>) => void> = [];
  closed = false;

  private constructor(
    readonly socket: WebSocket,
    readonly response: Response
  ) {
    socket.addEventListener("message", (event) => {
      const raw = String(event.data);
      const frame: Record<string, unknown> =
        raw === "pong" ? { type: "auto-pong" } : (JSON.parse(raw) as Record<string, unknown>);
      const waiter = this.waiters.shift();
      if (waiter) waiter(frame);
      else this.queue.push(frame);
    });
    socket.addEventListener("close", () => {
      this.closed = true;
    });
  }

  static async connect(
    credential: string,
    portal?: { portalId: string; portalName: string }
  ): Promise<FakeDevice> {
    const url = new URL(`${BASE}/device/ws`);
    if (portal) {
      url.searchParams.set("portalId", portal.portalId);
      url.searchParams.set("portalName", portal.portalName);
    }
    const response = await exports.default.fetch(url.toString(), {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${credential}` },
    });
    expect(response.status).toBe(101);
    const socket = response.webSocket;
    if (!socket) throw new Error("Expected a WebSocket upgrade response");
    socket.accept();
    return new FakeDevice(socket, response);
  }

  next(): Promise<Record<string, unknown>> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  pending(): readonly Record<string, unknown>[] {
    return this.queue;
  }

  async until(type: string): Promise<Record<string, unknown>> {
    for (;;) {
      const frame = await this.next();
      if (frame.type === type) return frame;
    }
  }

  send(frame: Record<string, unknown>): void {
    this.socket.send(JSON.stringify(frame));
  }

  close(code = 1000, reason = ""): Promise<void> {
    if (this.closed) return Promise.resolve();
    const closed = new Promise<void>((resolve) =>
      this.socket.addEventListener("close", () => resolve(), { once: true })
    );
    this.socket.close(code, reason);
    return closed;
  }
}

async function createUser(login = "device-user"): Promise<User> {
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO users (id, github_id, google_id, login, email, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(id, "7777", null, login, `${login}@example.com`, now, now)
    .run();
  return { id, login, email: `${login}@example.com`, provider: "github" };
}

async function createDevice(userId: string, credential = "device-credential-abc"): Promise<string> {
  const deviceId = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO devices (id, user_id, name, platform, token_hash, protocol_version, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(deviceId, userId, "workstation", "linux-x64", await sha256Hex(credential), 1, now)
    .run();
  return deviceId;
}

function deviceStub(deviceId: string): DurableObjectStub<DeviceSession> {
  return env.DEVICE_SESSION.get(
    env.DEVICE_SESSION.idFromName(deviceId)
  ) as DurableObjectStub<DeviceSession>;
}

async function connectDevice(
  user: User,
  credential: string
): Promise<{ deviceId: string; socket: FakeDevice }> {
  const deviceId = await createDevice(user.id, credential);
  const socket = await FakeDevice.connect(credential);
  openSockets.push(socket);
  socket.send({
    type: "hello",
    protocolVersion: 1,
    deviceId,
    name: "workstation",
    platform: "linux-x64",
    arch: "x64",
    cliVersion: "0.1.0",
    workspaceRoots: ["/home/user"],
    capabilities: ["exec"],
  });
  await socket.until("welcome");
  return { deviceId, socket };
}

async function connectMcpClient(user: User): Promise<Client> {
  const server = createServer({
    authInfo: {
      token: "test-token",
      clientId: "test-client",
      scopes: [],
      extra: { user },
    },
  });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

const openSockets: FakeDevice[] = [];
let mcpClient: Client | undefined;
let mcpServerClose: (() => Promise<void>) | undefined;

afterEach(async () => {
  await Promise.allSettled(openSockets.splice(0).map((socket) => socket.close(1000, "test end")));
  await mcpClient?.close();
  await mcpServerClose?.();
  mcpClient = undefined;
  mcpServerClose = undefined;
});

describe("device WebSocket transport", () => {
  it("rejects missing, invalid, and revoked credentials", async () => {
    const response = await exports.default.fetch(`${BASE}/device/ws`, {
      headers: { Upgrade: "websocket" },
    });
    expect(response.status).toBe(401);

    const unknown = await exports.default.fetch(`${BASE}/device/ws`, {
      headers: { Upgrade: "websocket", Authorization: "Bearer nope" },
    });
    expect(unknown.status).toBe(401);

    const nonUpgrade = await exports.default.fetch(`${BASE}/device/ws`, {
      headers: { Authorization: "Bearer nope" },
    });
    expect(nonUpgrade.status).toBe(426);
  });

  it("pairs a device, shows it online in the console, and runs exec through MCP", async () => {
    const user = await createUser();
    const deviceId = await createDevice(user.id);
    const credential = "device-credential-abc";

    const socket = await FakeDevice.connect(credential);
    openSockets.push(socket);
    socket.send({
      type: "hello",
      protocolVersion: 1,
      deviceId,
      name: "workstation",
      platform: "linux-x64",
      arch: "x64",
      cliVersion: "0.1.0",
      workspaceRoots: ["/home/user"],
      capabilities: ["exec"],
    });
    expect(await socket.until("welcome")).toMatchObject({ type: "welcome", protocolVersion: 1 });

    // The device shows as online in the console.
    const sessionToken = "ws-test-session-token";
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO console_sessions (token_hash, user_id, expires_at, created_at)
       VALUES (?, ?, ?, ?)`
    )
      .bind(await sha256Hex(sessionToken), user.id, new Date(Date.now() + 3600_000).toISOString(), now)
      .run();
    const jar: Jar = new Map([["shellbri_session", sessionToken]]);
    const devicesResponse = await request(jar, "/api/devices");
    expect(devicesResponse.status).toBe(200);
    const devicesBody = (await devicesResponse.json()) as {
      devices: Array<{ name: string; online: boolean }>;
    };
    const listed = devicesBody.devices.find((device) => device.name === "workstation");
    expect(listed?.online).toBe(true);

    // The exec tool forwards a call and returns the device result.
    mcpClient = await connectMcpClient(user);
    const execResultPromise = mcpClient.callTool({
      name: "exec",
      arguments: { command: "echo hello from device", timeoutMs: 5000 },
    });
    const callFrame = (await socket.until("call")) as {
      type: string;
      id: string;
      tool: string;
      args: { command: string; timeoutMs: number };
      deadlineMs: number;
    };
    socket.send({
      type: "result",
      id: callFrame.id,
      ok: true,
      result: { content: [{ type: "text", text: "stdout:\nhello from device\nexit: 0" }] },
    });
    const execResult = await execResultPromise;
    expect(callFrame.tool).toBe("exec");
    expect(callFrame.args.command).toBe("echo hello from device");
    expect(callFrame.deadlineMs).toBe(5000);
    expect(execResult.content).toEqual([
      { type: "text", text: "stdout:\nhello from device\nexit: 0" },
    ]);

    // list_devices reports it as online.
    const list = await mcpClient.callTool({ name: "list_devices", arguments: {} });
    const listText = list.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n");
    expect(listText).toContain("workstation");
    expect(listText).toContain("online");

    // An fs tool round trip: write a file, then read it back.
    const writeCall = mcpClient.callTool({
      name: "write",
      arguments: { path: "hello.txt", content: "hello fs" },
    });
    const writeFrame = (await socket.until("call")) as {
      id: string;
      tool: string;
      args: { path: string; content: string };
    };
    expect(writeFrame.tool).toBe("write");
    expect(writeFrame.args.content).toBe("hello fs");
    socket.send({
      type: "result",
      id: writeFrame.id,
      ok: true,
      result: { content: [{ type: "text", text: `Wrote ${writeFrame.args.path}` }] },
    });
    const writeResult = await writeCall;
    expect(writeResult.isError).not.toBe(true);

    const readCall = mcpClient.callTool({ name: "read", arguments: { path: "hello.txt" } });
    const readFrame = (await socket.until("call")) as { id: string; tool: string };
    expect(readFrame.tool).toBe("read");
    socket.send({
      type: "result",
      id: readFrame.id,
      ok: true,
      result: { content: [{ type: "text", text: "1: hello fs" }] },
    });
    const readResult = await readCall;
    expect(readResult.content).toEqual([{ type: "text", text: "1: hello fs" }]);

    const attachCall = mcpClient.callTool({
      name: "attach_file",
      arguments: { path: "screenshot.png" },
    });
    const attachFrame = (await socket.until("call")) as { id: string; tool: string; args: { path: string } };
    expect(attachFrame.tool).toBe("attach_file");
    expect(attachFrame.args).toEqual({ path: "screenshot.png" });
    socket.send({
      type: "result",
      id: attachFrame.id,
      ok: true,
      result: {
        content: [
          { type: "text", text: "Attached screenshot.png (image/png, 1B) as an image." },
          { type: "image", data: "AAAA", mimeType: "image/png" },
        ],
      },
    });
    const attachResult = await attachCall;
    expect(attachResult.isError).not.toBe(true);
    expect(attachResult.content).toEqual([
      { type: "text", text: "Attached screenshot.png (image/png, 1B) as an image." },
      { type: "image", data: "AAAA", mimeType: "image/png" },
    ]);

    await socket.close(1000, "test done");
  });

  it("reports an offline device and picks the single online one", async () => {
    const user = await createUser();
    const deviceId = await createDevice(user.id, "cred-offline");
    const socket = await FakeDevice.connect("cred-offline");
    openSockets.push(socket);
    socket.send({
      type: "hello",
      protocolVersion: 1,
      deviceId,
      name: "workstation",
      platform: "linux-x64",
      arch: "x64",
      cliVersion: "0.1.0",
      workspaceRoots: ["/home/user"],
      capabilities: ["exec"],
    });
    await socket.until("welcome");
    mcpClient = await connectMcpClient(user);

    // An explicit offline device gets an actionable error.
    const offline = await mcpClient.callTool({
      name: "exec",
      arguments: { command: "echo x", device: "does-not-exist" },
    });
    expect(offline.isError).toBe(true);
    const offlineText = offline.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n");
    expect(offlineText).toContain("No device named");
    expect(offlineText).toContain("workstation");

    // With exactly one online device, no device argument is needed.
    const execPromise = mcpClient.callTool({
      name: "exec",
      arguments: { command: "echo hi", timeoutMs: 5000 },
    });
    const call = (await socket.until("call")) as { id: string };
    socket.send({
      type: "result",
      id: call.id,
      ok: true,
      result: { content: [{ type: "text", text: "stdout:\nhi\nexit: 0" }] },
    });
    const execResult = await execPromise;
    expect(execResult.content).toEqual([{ type: "text", text: "stdout:\nhi\nexit: 0" }]);

    await socket.close(1000, "test done");
  });

  it("replaces an old socket, revokes with close code 4001, and fails pending calls", async () => {
    const user = await createUser();
    const deviceId = await createDevice(user.id, "cred-revoke");
    const first = await FakeDevice.connect("cred-revoke");
    openSockets.push(first);
    first.send({
      type: "hello",
      protocolVersion: 1,
      deviceId,
      name: "workstation",
      platform: "linux-x64",
      arch: "x64",
      cliVersion: "0.1.0",
      workspaceRoots: ["/home/user"],
      capabilities: ["exec"],
    });
    await first.until("welcome");

    // A second connection replaces the first with close code 4002.
    const second = await FakeDevice.connect("cred-revoke");
    openSockets.push(second);
    second.send({
      type: "hello",
      protocolVersion: 1,
      deviceId,
      name: "workstation",
      platform: "linux-x64",
      arch: "x64",
      cliVersion: "0.1.0",
      workspaceRoots: ["/home/user"],
      capabilities: ["exec"],
    });
    await second.until("welcome");
    await first.close(CLOSE_REPLACED, "Replaced by a newer connection");

    // A pending call fails cleanly when the device is revoked.
    mcpClient = await connectMcpClient(user);
    const pending = mcpClient.callTool({
      name: "exec",
      arguments: { command: "sleep 60", timeoutMs: 60_000 },
    });
    await second.until("call");

    const revoke = await exports.default.fetch(`${BASE}/device/revoke`, {
      method: "POST",
      headers: { Authorization: "Bearer cred-revoke" },
    });
    expect(revoke.status).toBe(204);
    await second.close(CLOSE_REVOKED, "Device was revoked");

    const result = await pending;
    expect(result.isError).toBe(true);
    const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    expect(text).toContain("Device was revoked");

    // The revoked credential can no longer connect.
    const rejected = await exports.default.fetch(`${BASE}/device/ws`, {
      headers: { Upgrade: "websocket", Authorization: "Bearer cred-revoke" },
    });
    expect(rejected.status).toBe(401);
  });

  it("cancels the device call when a modern HTTP MCP request is aborted", async () => {
    const user = await createUser();
    const { socket } = await connectDevice(user, "cred-modern-cancel");
    const handler = createMcpHandler(createServer);
    const tracked: Promise<unknown>[] = [];
    const authInfo = {
      token: "test-token",
      clientId: "test-client",
      scopes: [],
      extra: {
        user,
        waitUntil: (promise: Promise<unknown>) => {
          tracked.push(promise);
        },
      },
    };
    const meta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "1.0.0" },
      "io.modelcontextprotocol/clientCapabilities": {},
    };
    const controller = new AbortController();
    const responsePromise = handler.fetch(
      new Request(`${BASE}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "tools/call",
          "Mcp-Name": "exec",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "modern-cancel",
          method: "tools/call",
          params: {
            name: "exec",
            arguments: { command: "sleep 60", timeoutMs: 60_000 },
            _meta: meta,
          },
        }),
        signal: controller.signal,
      }),
      { authInfo }
    );

    const callFrame = (await socket.until("call")) as { id: string; tool: string };
    expect(callFrame.tool).toBe("exec");
    controller.abort("client cancelled");
    const response = await responsePromise;
    expect(response.status).toBe(499);

    const cancelFrame = await socket.until("cancel");
    expect(cancelFrame).toMatchObject({
      type: "cancel",
      id: callFrame.id,
      reason: "client cancelled",
    });
    expect(tracked).toHaveLength(1);
    await Promise.all(tracked);
    await handler.close();
    await socket.close(1000, "test done");
  });

  it("cancels the device call when a legacy stateless HTTP MCP request is aborted", async () => {
    const user = await createUser();
    const { socket } = await connectDevice(user, "cred-legacy-cancel");
    const handler = createMcpHandler(createServer);
    const tracked: Promise<unknown>[] = [];
    const authInfo = {
      token: "test-token",
      clientId: "test-client",
      scopes: [],
      extra: {
        user,
        waitUntil: (promise: Promise<unknown>) => {
          tracked.push(promise);
        },
      },
    };
    const controller = new AbortController();
    const responsePromise = handler.fetch(
      new Request(`${BASE}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "legacy-cancel",
          method: "tools/call",
          params: {
            name: "exec",
            arguments: { command: "sleep 60", timeoutMs: 60_000 },
          },
        }),
        signal: controller.signal,
      }),
      { authInfo }
    );

    const callFrame = (await socket.until("call")) as { id: string; tool: string };
    expect(callFrame.tool).toBe("exec");
    controller.abort("client cancelled");
    const response = await responsePromise;
    expect(response.status).toBe(200);
    await response.body?.cancel().catch(() => undefined);

    const cancelFrame = await socket.until("cancel");
    expect(cancelFrame).toMatchObject({
      type: "cancel",
      id: callFrame.id,
      reason: "client cancelled",
    });
    expect(tracked).toHaveLength(1);
    await Promise.all(tracked);
    await handler.close();
    await socket.close(1000, "test done");
  });

  it("queues 64 calls behind 32 active calls, rejects only when full, and cancels/promotes in FIFO order", async () => {
    const user = await createUser();
    const { deviceId, socket } = await connectDevice(user, "cred-queue");
    const stub = deviceStub(deviceId);

    const activeIds = Array.from({ length: 32 }, (_, index) => `active-${index}`);
    const activePromises = activeIds.map((id) =>
      stub.callTool("exec", { command: "sleep 60" }, 60_000, id)
    );
    const activeFrames: Array<{ id: string; deadlineMs: number }> = [];
    for (let index = 0; index < 32; index++) {
      activeFrames.push((await socket.until("call")) as { id: string; deadlineMs: number });
    }
    expect(new Set(activeFrames.map((frame) => frame.id))).toEqual(new Set(activeIds));
    for (const frame of activeFrames) expect(frame.deadlineMs).toBe(60_000);

    const queuedIds = Array.from({ length: 64 }, (_, index) => `queued-${index}`);
    const queuedPromises = queuedIds.map((id) =>
      stub.callTool("exec", { command: "queued" }, 60_000, id)
    );
    // A round trip after issuing the queued calls ensures the queue is full.
    await stub.status();
    const pendingFirst = await Promise.race([
      queuedPromises[0]!.then(() => "settled"),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve("pending"), 30)
      ),
    ]);
    expect(pendingFirst).toBe("pending");

    const duplicateActive = await stub.callTool("exec", {}, 60_000, activeIds[0]!);
    expect(duplicateActive).toEqual({
      ok: false,
      error: `Duplicate call id: ${activeIds[0]}`,
    });
    const duplicateQueued = await stub.callTool("exec", {}, 60_000, queuedIds[0]!);
    expect(duplicateQueued).toEqual({
      ok: false,
      error: `Duplicate call id: ${queuedIds[0]}`,
    });

    const overflow = await stub.callTool("exec", {}, 60_000, "overflow");
    expect(overflow).toEqual({
      ok: false,
      error: "Device is busy with too many pending calls.",
    });

    // A cancel that races ahead of registration is remembered as a tombstone.
    expect(await stub.cancelCall("before-register", "client cancelled")).toBe(false);
    expect(await stub.callTool("exec", {}, 60_000, "before-register")).toEqual({
      ok: false,
      error: "Cancelled: client cancelled",
    });

    // Cancelling a queued call resolves it without ever sending a device call
    // or a wire cancel frame (it was never dispatched).
    expect(await stub.cancelCall(queuedIds[1]!, "queued cancel")).toBe(true);
    expect(await queuedPromises[1]).toEqual({
      ok: false,
      error: "Cancelled: queued cancel",
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(socket.pending()).toEqual([]);

    // Cancelling an active call frees the slot and promotes the FIFO head with
    // only the remaining deadline budget.
    expect(await stub.cancelCall(activeIds[0]!, "active cancel")).toBe(true);
    expect(await activePromises[0]).toEqual({
      ok: false,
      error: "Cancelled: active cancel",
    });
    expect(await socket.until("cancel")).toMatchObject({
      type: "cancel",
      id: activeIds[0],
      reason: "active cancel",
    });
    const promoted = (await socket.until("call")) as { id: string; deadlineMs: number };
    expect(promoted.id).toBe(queuedIds[0]);
    expect(promoted.deadlineMs).toBeLessThanOrEqual(60_000 - 30);
    expect(promoted.deadlineMs).toBeGreaterThan(50_000);

    // Closing the socket fails both the remaining active and queued calls.
    await socket.close(1000, "queue test done");
    const remaining = await Promise.all([
      ...activePromises.slice(1),
      queuedPromises[0]!,
      ...queuedPromises.slice(2),
    ]);
    for (const result of remaining) {
      expect(result.ok).toBe(false);
      expect(result.ok ? "" : result.error).toContain("Device disconnected");
    }
  });

  it("refuses to silently pick between two online devices with the same name", async () => {
    const user = await createUser("dup-user");
    const first = await connectDevice(user, "cred-dup-1");
    const second = await connectDevice(user, "cred-dup-2");

    mcpClient = await connectMcpClient(user);
    const ambiguous = await mcpClient.callTool({
      name: "exec",
      arguments: { command: "echo hi", device: "workstation" },
    });
    expect(ambiguous.isError).toBe(true);
    const msg = ambiguous.content.map((p) => (p.type === "text" ? p.text : "")).join("\n");
    expect(msg).toContain('Multiple online devices are named "workstation"');
    expect(msg).toContain(first.deviceId);
    expect(msg).toContain(second.deviceId);

    await first.socket.close(1000, "done");
    await second.socket.close(1000, "done");
  });

  it("answers plain ping with pong and marks sockets offline when heartbeat goes stale", async () => {
    const user = await createUser("hb-user");
    const { deviceId, socket } = await connectDevice(user, "cred-hb");
    const stub = deviceStub(deviceId);

    // Plain "ping" gets Cloudflare's hibernation auto-response "pong".
    socket.socket.send("ping");
    expect(await socket.until("auto-pong")).toEqual({ type: "auto-pong" });
    expect((await stub.status()).online).toBe(true);

    // After >75s without a ping, status() prunes the stale socket.
    const statusAfterStale = await runInDurableObject(stub, async (instance) => {
      const realNow = Date.now();
      const spy = vi.spyOn(Date, "now").mockReturnValue(realNow + 80_000);
      try {
        return await instance.status();
      } finally {
        spy.mockRestore();
      }
    });
    expect(statusAfterStale.online).toBe(false);
  });

  async function connectPortal(
    deviceId: string,
    credential: string,
    portalId: string,
    portalName: string,
    workspaceRoot: string
  ): Promise<FakeDevice> {
    const socket = await FakeDevice.connect(credential, { portalId, portalName });
    socket.send({
      type: "hello",
      protocolVersion: 1,
      deviceId,
      name: "workstation",
      portalId,
      portalName,
      platform: "linux-x64",
      arch: "x64",
      cliVersion: "0.1.7",
      workspaceRoots: [workspaceRoot],
      capabilities: ["exec", "read", "read_process", "get_more_results"],
    });
    expect(await socket.until("welcome")).toMatchObject({ type: "welcome" });
    return socket;
  }

  it("keeps two portals online together, routes by name/id and sessionId, and only replaces same folder", async () => {
    const user = await createUser("multi-portal-user");
    const credential = "cred-multi-portal";
    const deviceId = await createDevice(user.id, credential);

    const alpha = await connectPortal(deviceId, credential, "aaaa1111aaaa1111", "alpha", "/code/alpha");
    const beta = await connectPortal(deviceId, credential, "bbbb2222bbbb2222", "beta", "/code/beta");

    mcpClient = await connectMcpClient(user);

    // list_devices shows both portals with name, folder, and online status.
    const listed = await mcpClient.callTool({ name: "list_devices", arguments: {} });
    const listText = listed.content.map((p) => (p.type === "text" ? p.text : "")).join("\n");
    expect(listText).toContain("alpha");
    expect(listText).toContain("/code/alpha");
    expect(listText).toContain("beta");
    expect(listText).toContain("/code/beta");
    expect(listText).toContain("online");

    // Missing `device` when multiple portals are online returns an error listing both.
    const missing = await mcpClient.callTool({
      name: "exec",
      arguments: { command: "pwd" },
    });
    expect(missing.isError).toBe(true);
    const missingText = missing.content.map((p) => (p.type === "text" ? p.text : "")).join("\n");
    expect(missingText).toContain("aaaa1111aaaa1111");
    expect(missingText).toContain("bbbb2222bbbb2222");

    // Explicit portal name routes to alpha; explicit portal id routes to beta.
    const alphaCall = mcpClient.callTool({
      name: "exec",
      arguments: { command: "pwd", device: "alpha" },
    });
    const alphaFrame = await alpha.until("call");
    alpha.send({
      type: "result",
      id: alphaFrame.id,
      ok: true,
      result: { content: [{ type: "text", text: "/code/alpha" }] },
    });
    expect(await alphaCall).toMatchObject({ content: [{ type: "text", text: "/code/alpha" }] });

    const betaCall = mcpClient.callTool({
      name: "exec",
      arguments: { command: "pwd", device: "bbbb2222bbbb2222" },
    });
    const betaFrame = await beta.until("call");
    beta.send({
      type: "result",
      id: betaFrame.id,
      ok: true,
      result: { content: [{ type: "text", text: "/code/beta" }] },
    });
    expect(await betaCall).toMatchObject({ content: [{ type: "text", text: "/code/beta" }] });

    // Follow-up calls (read_process, get_more_results) route to the originating portal without `device`.
    const procSessionId = formatPortalSessionId(deviceId, "bbbb2222bbbb2222", "proc-1");
    const readProc = mcpClient.callTool({
      name: "read_process",
      arguments: { sessionId: procSessionId },
    });
    const readProcFrame = await beta.until("call");
    expect(readProcFrame.tool).toBe("read_process");
    beta.send({
      type: "result",
      id: readProcFrame.id,
      ok: true,
      result: { content: [{ type: "text", text: "from-beta" }] },
    });
    expect(await readProc).toMatchObject({ content: [{ type: "text", text: "from-beta" }] });

    const searchSessionId = formatPortalSessionId(deviceId, "aaaa1111aaaa1111", "search-1");
    const moreSearch = mcpClient.callTool({
      name: "get_more_results",
      arguments: { sessionId: searchSessionId },
    });
    const moreSearchFrame = await alpha.until("call");
    expect(moreSearchFrame.tool).toBe("get_more_results");
    alpha.send({
      type: "result",
      id: moreSearchFrame.id,
      ok: true,
      result: { content: [{ type: "text", text: "from-alpha" }] },
    });
    expect(await moreSearch).toMatchObject({ content: [{ type: "text", text: "from-alpha" }] });

    // Connecting a second daemon for alpha replaces alpha only; beta stays connected.
    const alphaClosed = new Promise<number>((resolve) =>
      alpha.socket.addEventListener("close", (event) => resolve(event.code), { once: true })
    );
    const alphaReplacement = await connectPortal(
      deviceId,
      credential,
      "aaaa1111aaaa1111",
      "alpha",
      "/code/alpha"
    );
    expect(await alphaClosed).toBe(CLOSE_REPLACED);
    expect(beta.closed).toBe(false);

    await alphaReplacement.close(1000, "done");
    await beta.close(1000, "done");
  });

  it("supports an old daemon without portalId", async () => {
    const user = await createUser("legacy-daemon-user");
    const { deviceId, socket } = await connectDevice(user, "cred-legacy");

    mcpClient = await connectMcpClient(user);
    const call = mcpClient.callTool({ name: "exec", arguments: { command: "echo legacy" } });
    const frame = await socket.until("call");
    socket.send({
      type: "result",
      id: frame.id,
      ok: true,
      result: { content: [{ type: "text", text: "legacy" }] },
    });
    expect(await call).toMatchObject({ content: [{ type: "text", text: "legacy" }] });

    const listed = await mcpClient.callTool({ name: "list_devices", arguments: {} });
    const listText = listed.content.map((p) => (p.type === "text" ? p.text : "")).join("\n");
    expect(listText).toContain(deviceId);
    expect(listText).toContain("online");

    await socket.close(1000, "done");
  });

  it("closes all portals when a device is revoked", async () => {
    const user = await createUser("revoke-portals-user");
    const credential = "cred-revoke-portals";
    const deviceId = await createDevice(user.id, credential);

    const alpha = await connectPortal(deviceId, credential, "1111aaaa1111aaaa", "alpha", "/code/alpha");
    const beta = await connectPortal(deviceId, credential, "2222bbbb2222bbbb", "beta", "/code/beta");

    const alphaClosed = new Promise<number>((resolve) =>
      alpha.socket.addEventListener("close", (event) => resolve(event.code), { once: true })
    );
    const betaClosed = new Promise<number>((resolve) =>
      beta.socket.addEventListener("close", (event) => resolve(event.code), { once: true })
    );

    const revokeResponse = await exports.default.fetch(`${BASE}/device/revoke`, {
      method: "POST",
      headers: { Authorization: `Bearer ${credential}` },
    });
    expect(revokeResponse.status).toBe(204);
    expect(await alphaClosed).toBe(CLOSE_REVOKED);
    expect(await betaClosed).toBe(CLOSE_REVOKED);
  });

  it("refuses to guess when two portals share the same folder name", async () => {
    const user = await createUser("dup-portal-user");
    const credential = "cred-dup-portal";
    const deviceId = await createDevice(user.id, credential);

    const first = await connectPortal(deviceId, credential, "cccc1111cccc1111", "app", "/work/a/app");
    const second = await connectPortal(deviceId, credential, "dddd2222dddd2222", "app", "/work/b/app");

    mcpClient = await connectMcpClient(user);
    const ambiguous = await mcpClient.callTool({
      name: "exec",
      arguments: { command: "pwd", device: "app" },
    });
    expect(ambiguous.isError).toBe(true);
    const msg = ambiguous.content.map((p) => (p.type === "text" ? p.text : "")).join("\n");
    expect(msg).toContain("cccc1111cccc1111");
    expect(msg).toContain("dddd2222dddd2222");
    expect(msg).toContain("/work/a/app");
    expect(msg).toContain("/work/b/app");

    await first.close(1000, "done");
    await second.close(1000, "done");
  });

  it("lists portals only while connected and stores nothing about portals in D1", async () => {
    const tableRow = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'portals'"
    ).first<{ name: string }>();
    expect(tableRow).toBeNull();

    const user = await createUser("connected-only-user");
    const credential = "cred-connected-only";
    const deviceId = await createDevice(user.id, credential);
    const jar: Jar = new Map([["shellbri_session", await createSession(env.DB, user.id)]]);

    const alpha = await connectPortal(deviceId, credential, "1111eeee1111eeee", "alpha", "/code/alpha");
    const beta = await connectPortal(deviceId, credential, "2222ffff2222ffff", "beta", "/code/beta");

    mcpClient = await connectMcpClient(user);

    // Both portals appear while connected in both list_devices and /api/devices.
    const apiBefore = await request(jar, "/api/devices");
    const bodyBefore = (await apiBefore.json()) as {
      devices: Array<{ id: string; online: boolean; portals: Array<{ id: string; name: string }> }>;
    };
    expect(bodyBefore.devices[0]?.portals.map((p) => p.name).sort()).toEqual(["alpha", "beta"]);

    // Disconnect alpha; alpha disappears immediately while beta stays listed.
    await alpha.close(1000, "done");

    const listedAfterAlpha = await mcpClient.callTool({ name: "list_devices", arguments: {} });
    const listTextAfterAlpha = listedAfterAlpha.content
      .map((p) => (p.type === "text" ? p.text : ""))
      .join("\n");
    expect(listTextAfterAlpha).not.toContain("1111eeee1111eeee");
    expect(listTextAfterAlpha).not.toContain("/code/alpha");
    expect(listTextAfterAlpha).toContain("beta");
    expect(listTextAfterAlpha).toContain("/code/beta");

    const apiAfterAlpha = await request(jar, "/api/devices");
    const bodyAfterAlpha = (await apiAfterAlpha.json()) as {
      devices: Array<{ id: string; online: boolean; portals: Array<{ id: string; name: string }> }>;
    };
    expect(bodyAfterAlpha.devices[0]?.online).toBe(true);
    expect(bodyAfterAlpha.devices[0]?.portals.map((p) => p.name)).toEqual(["beta"]);

    // Follow-up session call for disconnected alpha fails rather than routing to beta.
    const staleSession = formatPortalSessionId(deviceId, "1111eeee1111eeee", "proc-stale");
    const followUp = await mcpClient.callTool({
      name: "read_process",
      arguments: { sessionId: staleSession },
    });
    expect(followUp.isError).toBe(true);
    const followUpText = followUp.content.map((p) => (p.type === "text" ? p.text : "")).join("\n");
    expect(followUpText).toContain("1111eeee1111eeee");
    expect(followUpText).toContain("offline");

    // Disconnect beta; device is now offline with no portals listed.
    await beta.close(1000, "done");

    const listedAfterAll = await mcpClient.callTool({ name: "list_devices", arguments: {} });
    const listTextAfterAll = listedAfterAll.content
      .map((p) => (p.type === "text" ? p.text : ""))
      .join("\n");
    expect(listTextAfterAll).toContain("offline");
    expect(listTextAfterAll).not.toContain("beta");

    const apiAfterAll = await request(jar, "/api/devices");
    const bodyAfterAll = (await apiAfterAll.json()) as {
      devices: Array<{ id: string; online: boolean; portals: Array<{ id: string; name: string }> }>;
    };
    expect(bodyAfterAll.devices[0]?.online).toBe(false);
    expect(bodyAfterAll.devices[0]?.portals).toEqual([]);
  });

  it("isolates per-portal call limits, queues, and disconnect failures within one DO", async () => {
    const user = await createUser("isolation-user");
    const credential = "cred-isolation";
    const deviceId = await createDevice(user.id, credential);

    const alpha = await connectPortal(deviceId, credential, "aaaa3333aaaa3333", "alpha", "/code/alpha");
    const beta = await connectPortal(deviceId, credential, "bbbb4444bbbb4444", "beta", "/code/beta");

    const stub = env.DEVICE_SESSION.get(
      env.DEVICE_SESSION.idFromName(deviceId)
    ) as DurableObjectStub<DeviceSession>;

    // Fill alpha's 32 active + 64 queued slots (96 calls).
    const alphaCalls = Array.from({ length: 96 }, (_, i) =>
      stub.callTool("exec", { command: `echo ${i}` }, 30_000, `alpha-${i}`, "aaaa3333aaaa3333")
    );
    // Drain the 32 active frames on alpha so the queue is populated.
    for (let i = 0; i < 32; i++) {
      await alpha.until("call");
    }

    // 97th call to alpha is rejected because alpha's queue is full.
    const alphaOverflow = await stub.callTool(
      "exec",
      { command: "echo overflow" },
      30_000,
      "alpha-overflow",
      "aaaa3333aaaa3333"
    );
    expect(alphaOverflow).toEqual({
      ok: false,
      error: "Device is busy with too many pending calls.",
    });

    // Meanwhile, beta has its own limit and queue and accepts calls immediately.
    const betaCall = stub.callTool("exec", { command: "echo beta" }, 30_000, "beta-1", "bbbb4444bbbb4444");
    const betaFrame = await beta.until("call");
    expect(betaFrame.id).toBe("beta-1");

    // Disconnecting alpha fails all of alpha's pending & queued calls, but leaves beta untouched.
    await alpha.close(1000, "alpha gone");
    const alphaResults = await Promise.all(alphaCalls);
    expect(alphaResults.every((r) => !r.ok && r.error.includes("Device disconnected"))).toBe(true);

    // Beta's in-flight call still succeeds normally.
    beta.send({
      type: "result",
      id: betaFrame.id,
      ok: true,
      result: { content: [{ type: "text", text: "beta-ok" }] },
    });
    expect(await betaCall).toEqual({
      ok: true,
      result: { content: [{ type: "text", text: "beta-ok" }] },
    });

    await beta.close(1000, "done");
  });

  it("rebuilds per-portal and legacy socket state after hibernation", async () => {
    const user = await createUser("hibernate-user");
    const credential = "cred-hibernate";
    const deviceId = await createDevice(user.id, credential);

    const alpha = await connectPortal(deviceId, credential, "aaaa5555aaaa5555", "alpha", "/code/alpha");
    const beta = await connectPortal(deviceId, credential, "bbbb6666bbbb6666", "beta", "/code/beta");
    const legacy = await FakeDevice.connect(credential);
    legacy.send({
      type: "hello",
      protocolVersion: 1,
      deviceId,
      name: "workstation",
      platform: "linux-x64",
      arch: "x64",
      cliVersion: "0.1.0",
      workspaceRoots: ["/legacy"],
      capabilities: ["exec"],
    });
    expect(await legacy.until("welcome")).toMatchObject({ type: "welcome" });

    const stub = env.DEVICE_SESSION.get(
      env.DEVICE_SESSION.idFromName(deviceId)
    ) as DurableObjectStub<DeviceSession>;

    await runInDurableObject(stub, async (_instance, state) => {
      // Sockets are tagged per portal (and legacy) inside the single device DO.
      expect(state.getWebSockets()).toHaveLength(3);
      expect(state.getWebSockets("portal:aaaa5555aaaa5555")).toHaveLength(1);
      expect(state.getWebSockets("portal:bbbb6666bbbb6666")).toHaveLength(1);
      expect(state.getWebSockets("legacy")).toHaveLength(1);

      // Constructing a fresh DeviceSession simulates waking from hibernation.
      const rebuilt = new DeviceSession(state, env as unknown as Env);
      const status = await rebuilt.status();
      expect(status.online).toBe(true);
      expect(status.legacy?.workspaceRoots).toEqual(["/legacy"]);
      expect(
        status.portals.map((p) => ({ id: p.id, name: p.name, root: p.workspaceRoot })).sort((a, b) =>
          a.id.localeCompare(b.id)
        )
      ).toEqual([
        { id: "aaaa5555aaaa5555", name: "alpha", root: "/code/alpha" },
        { id: "bbbb6666bbbb6666", name: "beta", root: "/code/beta" },
      ]);

      // Verify calls route through the rebuilt slots and resolve via webSocketMessage.
      const alphaCall = rebuilt.callTool(
        "exec",
        { command: "pwd" },
        5_000,
        "hib-alpha",
        "aaaa5555aaaa5555"
      );
      const alphaServerWs = state.getWebSockets("portal:aaaa5555aaaa5555")[0]!;
      await rebuilt.webSocketMessage(
        alphaServerWs,
        JSON.stringify({
          type: "result",
          id: "hib-alpha",
          ok: true,
          result: { content: [{ type: "text", text: "/code/alpha" }] },
        })
      );
      expect(await alphaCall).toEqual({
        ok: true,
        result: { content: [{ type: "text", text: "/code/alpha" }] },
      });

      const legacyCall = rebuilt.callTool("exec", { command: "pwd" }, 5_000, "hib-legacy", null);
      const legacyServerWs = state.getWebSockets("legacy")[0]!;
      await rebuilt.webSocketMessage(
        legacyServerWs,
        JSON.stringify({
          type: "result",
          id: "hib-legacy",
          ok: true,
          result: { content: [{ type: "text", text: "/legacy" }] },
        })
      );
      expect(await legacyCall).toEqual({
        ok: true,
        result: { content: [{ type: "text", text: "/legacy" }] },
      });
    });

    // Verify each client socket received the exact call frame sent by the rebuilt DO.
    expect((await alpha.until("call")).id).toBe("hib-alpha");
    expect((await legacy.until("call")).id).toBe("hib-legacy");

    await alpha.close(1000, "done");
    await beta.close(1000, "done");
    await legacy.close(1000, "done");
  });
});
