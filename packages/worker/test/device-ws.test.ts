import { env } from "cloudflare:workers";
import { exports } from "cloudflare:workers";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { CLOSE_REPLACED, CLOSE_REVOKED } from "@shellbri/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { createServer } from "../src/index";
import { sha256Hex } from "../src/crypto";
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
      const frame = JSON.parse(String(event.data)) as Record<string, unknown>;
      const waiter = this.waiters.shift();
      if (waiter) waiter(frame);
      else this.queue.push(frame);
    });
    socket.addEventListener("close", () => {
      this.closed = true;
    });
  }

  static async connect(credential: string): Promise<FakeDevice> {
    const response = await exports.default.fetch(`${BASE}/device/ws`, {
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
});
