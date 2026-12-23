import type { AddressInfo } from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import type { DeviceConfig } from "../src/config.js";
import { DeviceDaemon } from "../src/daemon.js";
import {
  DaemonEventBus,
  type ToolEndEvent,
  type ToolStartEvent,
} from "../src/events.js";
import { getProcessSession } from "../src/process-sessions.js";

const servers: WebSocketServer[] = [];
const sockets: WebSocket[] = [];
const tempDirs: string[] = [];

function deviceConfig(origin: string, workspaceRoots: string[]): DeviceConfig {
  return {
    origin,
    deviceId: "device-123",
    credential: "credential-xyz",
    name: "test device",
    platform: "linux-x64",
    protocolVersion: 1,
    createdAt: "2026-12-21T00:00:00.000Z",
    workspaceRoots,
  };
}

function messageQueue(socket: WebSocket) {
  const messages: Array<Record<string, unknown>> = [];
  const waiters: Array<{
    predicate: (message: Record<string, unknown>) => boolean;
    resolve: (message: Record<string, unknown>) => void;
  }> = [];
  socket.on("message", (data) => {
    const message = JSON.parse(data.toString()) as Record<string, unknown>;
    const waiterIndex = waiters.findIndex((waiter) => waiter.predicate(message));
    if (waiterIndex >= 0) {
      const [waiter] = waiters.splice(waiterIndex, 1);
      waiter!.resolve(message);
      return;
    }
    messages.push(message);
  });
  return {
    next(predicate: (message: Record<string, unknown>) => boolean = (message) => message.type === "result") {
      return new Promise<Record<string, unknown>>((resolve) => {
        const index = messages.findIndex(predicate);
        if (index >= 0) {
          const [message] = messages.splice(index, 1);
          resolve(message!);
          return;
        }
        waiters.push({ predicate, resolve });
      });
    },
  };
}

function resultText(message: Record<string, unknown>): string {
  const result = message.result as { content: Array<{ text: string }> };
  return result.content.map((part) => part.text).join("\n");
}

async function startServer(
  onConnection: (socket: WebSocket) => void
): Promise<string> {
  const server = new WebSocketServer({ port: 0 });
  servers.push(server);
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  server.on("connection", (socket) => {
    sockets.push(socket);
    onConnection(socket);
  });
  return `http://127.0.0.1:${port}`;
}

async function startWelcomeServer(): Promise<string> {
  return startServer((socket) => {
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString()) as Record<string, unknown>;
      if (message.type === "hello") {
        socket.send(
          JSON.stringify({ type: "welcome", protocolVersion: 1, serverTime: new Date().toISOString() })
        );
      }
    });
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

afterEach(async () => {
  await Promise.allSettled(sockets.splice(0).map((socket) => socket.close(1000)));
  await Promise.allSettled(
    servers.splice(0).map(
      (server) => new Promise<void>((resolve) => server.close(() => resolve()))
    )
  );
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("DaemonEventBus", () => {
  it("delivers typed events and supports unsubscribe", () => {
    const bus = new DaemonEventBus();
    const statuses: string[] = [];
    const off = bus.on("tool:end", (event) => statuses.push(event.status));
    bus.emit("tool:end", {
      callId: "call-1",
      status: "ok",
      durationMs: 12,
      resultPreview: "done",
    });
    off();
    bus.emit("tool:end", {
      callId: "call-2",
      status: "error",
      durationMs: 4,
      resultPreview: "failed",
    });
    expect(statuses).toEqual(["ok"]);
  });

  it("isolates listener failures so the daemon never breaks", () => {
    const bus = new DaemonEventBus();
    const seen: boolean[] = [];
    bus.on("daemon:paused", () => {
      throw new Error("listener failed");
    });
    bus.on("daemon:paused", (event) => seen.push(event.paused));
    expect(() => bus.emit("daemon:paused", { paused: true })).not.toThrow();
    expect(seen).toEqual([true]);
  });
});

describe("DeviceDaemon events and pause gate", () => {
  it("emits status/tool events and rejects calls while paused without dropping the socket", async () => {
    const origin = await startWelcomeServer();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "shellbri-events-"));
    tempDirs.push(workspace);
    const bus = new DaemonEventBus();
    const wsStatuses: string[] = [];
    const starts: ToolStartEvent[] = [];
    const ends: ToolEndEvent[] = [];
    const pausedEvents: boolean[] = [];
    bus.on("ws:status", (event) => wsStatuses.push(event.status));
    bus.on("tool:start", (event) => starts.push(event));
    bus.on("tool:end", (event) => ends.push(event));
    bus.on("daemon:paused", (event) => pausedEvents.push(event.paused));

    const daemon = new DeviceDaemon(deviceConfig(origin, [workspace]), {
      workspaceRoots: [workspace],
      reconnectBaseMs: 20,
      reconnectMaxMs: 100,
      log: () => undefined,
      errorLog: () => undefined,
      events: bus,
    });
    const runPromise = daemon.run();
    await waitFor(() => wsStatuses.includes("online"));
    const socket = sockets[0]!;
    const queue = messageQueue(socket);

    socket.send(
      JSON.stringify({
        type: "call",
        id: "call-ok",
        tool: "exec",
        args: { command: "printf 'hi'" },
        deadlineMs: 5000,
      })
    );
    const okResult = await queue.next((message) => message.type === "result" && message.id === "call-ok");
    expect(resultText(okResult)).toContain("hi");
    await waitFor(() => ends.length === 1);
    expect(starts[0]).toMatchObject({
      callId: "call-ok",
      tool: "exec",
      summary: "printf 'hi'",
    });
    expect(ends[0]).toMatchObject({ callId: "call-ok", status: "ok" });
    expect(ends[0]!.resultPreview).toContain("exit: 0");

    daemon.setPaused(true);
    expect(daemon.isPaused()).toBe(true);
    expect(pausedEvents).toEqual([true]);

    socket.send(
      JSON.stringify({
        type: "call",
        id: "call-paused",
        tool: "exec",
        args: { command: "printf 'nope'" },
        deadlineMs: 5000,
      })
    );
    const pausedResult = await queue.next(
      (message) => message.type === "result" && message.id === "call-paused"
    );
    expect(resultText(pausedResult)).toContain("Daemon paused by user");
    expect((pausedResult.result as { isError?: boolean }).isError).toBe(true);
    expect(socket.readyState).toBe(WebSocket.OPEN);
    await waitFor(() => ends.length === 2);
    expect(ends[1]).toMatchObject({ callId: "call-paused", status: "blocked" });

    daemon.setPaused(false);
    socket.send(
      JSON.stringify({
        type: "call",
        id: "call-resumed",
        tool: "exec",
        args: { command: "printf 'resumed'" },
        deadlineMs: 5000,
      })
    );
    const resumedResult = await queue.next(
      (message) => message.type === "result" && message.id === "call-resumed"
    );
    expect(resultText(resumedResult)).toContain("resumed");
    expect(pausedEvents).toEqual([true, false]);

    daemon.stop();
    await runPromise;
    expect(wsStatuses).toContain("offline");
  });

  it("cancels an active exec call with SIGTERM by call id", async () => {
    const origin = await startWelcomeServer();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "shellbri-cancel-"));
    tempDirs.push(workspace);
    const bus = new DaemonEventBus();
    const starts: ToolStartEvent[] = [];
    const ends: ToolEndEvent[] = [];
    bus.on("tool:start", (event) => starts.push(event));
    bus.on("tool:end", (event) => ends.push(event));

    const daemon = new DeviceDaemon(deviceConfig(origin, [workspace]), {
      workspaceRoots: [workspace],
      reconnectBaseMs: 20,
      reconnectMaxMs: 100,
      log: () => undefined,
      errorLog: () => undefined,
      events: bus,
    });
    const runPromise = daemon.run();
    await waitFor(() => sockets.length === 1);
    const socket = sockets[0]!;
    const queue = messageQueue(socket);

    socket.send(
      JSON.stringify({
        type: "call",
        id: "call-sleep",
        tool: "exec",
        args: { command: "sleep 5", timeoutMs: 10_000, yieldTimeMs: 10_000 },
        deadlineMs: 15_000,
      })
    );
    await waitFor(() => starts.length === 1);
    expect(daemon.cancelCall("call-sleep")).toBe(true);
    const result = await queue.next((message) => message.type === "result" && message.id === "call-sleep");
    expect(resultText(result)).toContain("Cancelled");
    await waitFor(() => ends.length === 1);
    expect(ends[0]).toMatchObject({ callId: "call-sleep", status: "error" });
    expect(daemon.cancelCall("unknown-call")).toBe(false);

    daemon.stop();
    await runPromise;
  });

  it("captures unified diffs for write and edit calls without changing results", async () => {
    const origin = await startWelcomeServer();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "shellbri-diff-"));
    tempDirs.push(workspace);
    const bus = new DaemonEventBus();
    const ends: ToolEndEvent[] = [];
    bus.on("tool:end", (event) => ends.push(event));

    const daemon = new DeviceDaemon(deviceConfig(origin, [workspace]), {
      workspaceRoots: [workspace],
      reconnectBaseMs: 20,
      reconnectMaxMs: 100,
      log: () => undefined,
      errorLog: () => undefined,
      events: bus,
    });
    const runPromise = daemon.run();
    await waitFor(() => sockets.length === 1);
    const socket = sockets[0]!;
    const queue = messageQueue(socket);

    socket.send(
      JSON.stringify({
        type: "call",
        id: "call-write",
        tool: "write",
        args: { path: "note.txt", content: "hello\n" },
        deadlineMs: 5000,
      })
    );
    const writeResult = await queue.next(
      (message) => message.type === "result" && message.id === "call-write"
    );
    expect(resultText(writeResult)).toContain("Wrote");
    await waitFor(() => ends.length === 1);
    expect(ends[0]!.diff).toContain("+hello");

    socket.send(
      JSON.stringify({
        type: "call",
        id: "call-edit",
        tool: "edit",
        args: { path: "note.txt", edits: [{ oldText: "hello", newText: "world" }] },
        deadlineMs: 5000,
      })
    );
    const editResult = await queue.next(
      (message) => message.type === "result" && message.id === "call-edit"
    );
    expect(resultText(editResult)).toContain("-hello");
    expect(resultText(editResult)).toContain("+world");
    await waitFor(() => ends.length === 2);
    expect(ends[1]!.diff).toContain("-hello");
    expect(ends[1]!.diff).toContain("+world");

    daemon.stop();
    await runPromise;
  });

  it("cancels an active start_process session by call id with SIGTERM", async () => {
    const origin = await startWelcomeServer();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "shellbri-proc-cancel-"));
    tempDirs.push(workspace);
    const daemon = new DeviceDaemon(deviceConfig(origin, [workspace]), {
      workspaceRoots: [workspace],
      reconnectBaseMs: 20,
      reconnectMaxMs: 100,
      log: () => undefined,
      errorLog: () => undefined,
    });
    const runPromise = daemon.run();
    await waitFor(() => sockets.length === 1);
    const socket = sockets[0]!;
    const queue = messageQueue(socket);

    socket.send(
      JSON.stringify({
        type: "call",
        id: "call-process",
        tool: "start_process",
        args: { command: "sleep 5" },
        deadlineMs: 5000,
      })
    );
    const result = await queue.next(
      (message) => message.type === "result" && message.id === "call-process"
    );
    const sessionId = /Started process session ([A-Za-z0-9-]+)/.exec(resultText(result))?.[1];
    expect(sessionId).toBeDefined();
    const session = getProcessSession(sessionId!);
    expect(session?.running).toBe(true);
    expect(daemon.cancelCall("call-process")).toBe(true);
    await waitFor(() => session !== undefined && !session.running);

    daemon.stop();
    await runPromise;
  });
});
