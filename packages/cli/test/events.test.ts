import type { AddressInfo } from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import type { DeviceConfig } from "../src/config.js";
import { appendRollingTail, DeviceDaemon } from "../src/daemon.js";
import {
  DaemonEventBus,
  type ToolEndEvent,
  type ToolOutputEvent,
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
  const result = message.result as {
    content: Array<{ type: string; text?: string }>;
  };
  return result.content
    .map((part) => (part.type === "text" ? part.text ?? "" : ""))
    .join("\n");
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

describe("appendRollingTail", () => {
  it("drops a leading partial line at the slice boundary", () => {
    expect(appendRollingTail("abcd", "\nrest", 5)).toBe("rest");
  });

  it("keeps content when the slice boundary ends on a newline", () => {
    expect(appendRollingTail("", "xxxxab\n", 3)).toBe("ab\n");
    expect(appendRollingTail("", "xxxx\nabc", 4)).toBe("abc");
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

  it("emits throttled, bounded live output only for an active exec and clears it before tool:end", async () => {
    const origin = await startWelcomeServer();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "shellbri-live-"));
    tempDirs.push(workspace);
    const bus = new DaemonEventBus();
    const outputs: ToolOutputEvent[] = [];
    const ends: ToolEndEvent[] = [];
    const order: string[] = [];
    bus.on("tool:output", (event) => {
      outputs.push(event);
      order.push("output");
    });
    bus.on("tool:end", (event) => {
      ends.push(event);
      order.push("end");
    });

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
        id: "call-live",
        tool: "exec",
        args: {
          command:
            "node -e \"process.stdout.write('a'.repeat(30000)); setTimeout(() => process.stdout.write('\\nTAIL\\n'), 250)\"",
          timeoutMs: 5000,
        },
        deadlineMs: 5000,
      })
    );
    const result = await queue.next(
      (message) => message.type === "result" && message.id === "call-live"
    );
    expect(resultText(result)).toContain("exit: 0");
    await waitFor(() => ends.length === 1);
    const outputCountAtEnd = outputs.length;
    expect(outputCountAtEnd).toBeGreaterThan(0);
    for (const event of outputs) {
      expect(event.callId).toBe("call-live");
      expect(event.output.length).toBeLessThanOrEqual(24_000);
      expect(event.output).toBe("a".repeat(24_000));
      expect(event.totalLines).toBe(1);
    }
    expect(order[order.length - 1]).toBe("end");
    expect(ends[0]).toMatchObject({
      callId: "call-live",
      status: "ok",
      exitCode: 0,
      exitLabel: "exit 0",
    });
    expect(ends[0]!.output).toContain("TAIL");
    expect(ends[0]!.output!.length).toBeGreaterThan(16 * 1024);

    // The pending throttle timer was cancelled before tool:end, so nothing
    // fires after the call finished.
    await new Promise((resolve) => setTimeout(resolve, 180));
    expect(outputs.length).toBe(outputCountAtEnd);

    daemon.stop();
    await runPromise;
  });

  it("does not stream live output for start_process and reports explicit exit metadata for exec", async () => {
    const origin = await startWelcomeServer();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "shellbri-no-live-"));
    tempDirs.push(workspace);
    const bus = new DaemonEventBus();
    const outputs: ToolOutputEvent[] = [];
    const ends: ToolEndEvent[] = [];
    bus.on("tool:output", (event) => outputs.push(event));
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
        id: "call-proc-live",
        tool: "start_process",
        args: {
          command:
            "node -e \"process.stdout.write('proc-live'); setTimeout(() => {}, 300)\"",
        },
        deadlineMs: 5000,
      })
    );
    const procResult = await queue.next(
      (message) => message.type === "result" && message.id === "call-proc-live"
    );
    const procSessionId = /Started process session ([A-Za-z0-9-]+)/.exec(
      resultText(procResult)
    )?.[1];
    expect(procSessionId).toBeDefined();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(outputs).toHaveLength(0);
    await waitFor(() => ends.length === 1);
    expect(ends[0]).toMatchObject({ callId: "call-proc-live" });
    expect(ends[0]!.exitCode).toBeUndefined();
    expect(ends[0]!.exitLabel).toBeUndefined();

    const procSession = getProcessSession(procSessionId!);
    expect(procSession?.running).toBe(true);
    expect(daemon.cancelCall("call-proc-live")).toBe(true);
    await waitFor(() => procSession !== undefined && !procSession.running);

    socket.send(
      JSON.stringify({
        type: "call",
        id: "call-exit3",
        tool: "exec",
        args: { command: "sh -c 'exit 3'", timeoutMs: 5000 },
        deadlineMs: 5000,
      })
    );
    const exitResult = await queue.next(
      (message) => message.type === "result" && message.id === "call-exit3"
    );
    expect(resultText(exitResult)).toContain("exit: 3");
    await waitFor(() => ends.length === 2);
    expect(ends[1]).toMatchObject({
      callId: "call-exit3",
      status: "error",
      exitCode: 3,
      exitLabel: "exit 3",
    });
    expect(outputs).toHaveLength(0);

    daemon.stop();
    await runPromise;
  });

  it("does not report exit metadata for a yielded exec whose stdout contains an exit line", async () => {
    const origin = await startWelcomeServer();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "shellbri-yielded-exit-"));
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
        id: "call-yielded-exit",
        tool: "exec",
        args: {
          command: "node -e \"console.log('exit: 42'); setTimeout(() => {}, 3000)\"",
          timeoutMs: 5000,
          yieldTimeMs: 200,
        },
        deadlineMs: 15_000,
      })
    );
    const result = await queue.next(
      (message) => message.type === "result" && message.id === "call-yielded-exit"
    );
    expect(resultText(result)).toContain("Command is still running");
    expect(resultText(result)).toContain("exit: 42");
    await waitFor(() => ends.length === 1);
    expect(ends[0]).toMatchObject({ callId: "call-yielded-exit", status: "ok" });
    expect(ends[0]!.exitCode).toBeUndefined();
    expect(ends[0]!.exitLabel).toBeUndefined();

    daemon.stop();
    await runPromise;
  });

  it("blocks mutating tools and allows read/search tools in read-only mode", async () => {
    const hellos: Array<Record<string, unknown>> = [];
    const origin = await startServer((socket) => {
      socket.on("message", (data) => {
        const message = JSON.parse(data.toString()) as Record<string, unknown>;
        if (message.type === "hello") {
          hellos.push(message);
          socket.send(
            JSON.stringify({
              type: "welcome",
              protocolVersion: 1,
              serverTime: new Date().toISOString(),
            })
          );
        }
      });
    });
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "shellbri-readonly-"));
    tempDirs.push(workspace);
    fs.writeFileSync(path.join(workspace, "note.txt"), "needle\n");
    const bus = new DaemonEventBus();
    const ends: ToolEndEvent[] = [];
    bus.on("tool:end", (event) => ends.push(event));

    const daemon = new DeviceDaemon(deviceConfig(origin, [workspace]), {
      workspaceRoots: [workspace],
      readOnly: true,
      reconnectBaseMs: 20,
      reconnectMaxMs: 100,
      log: () => undefined,
      errorLog: () => undefined,
      events: bus,
    });
    const runPromise = daemon.run();
    await waitFor(() => hellos.length === 1);
    expect(hellos[0]).toMatchObject({ type: "hello", protocolVersion: 1 });
    expect(new Set(hellos[0]!.capabilities as string[])).toEqual(
      new Set([
        "read",
        "attach_file",
        "ls",
        "find",
        "grep",
        "get_more_results",
        "stop_search",
        "read_process",
        "list_sessions",
        "get_config",
        "history",
      ])
    );

    const socket = sockets[0]!;
    const queue = messageQueue(socket);
    const blockedCalls: Array<{ tool: string; args: Record<string, unknown> }> = [
      { tool: "exec", args: { command: "printf nope" } },
      { tool: "write", args: { path: "new.txt", content: "nope" } },
      {
        tool: "edit",
        args: {
          path: "note.txt",
          edits: [{ oldText: "needle", newText: "changed" }],
        },
      },
      { tool: "start_process", args: { command: "printf nope" } },
      { tool: "send_input", args: { sessionId: "missing", input: "nope" } },
      { tool: "stop_process", args: { sessionId: "missing" } },
    ];
    for (const { tool, args } of blockedCalls) {
      const callId = `readonly-blocked-${tool}`;
      socket.send(
        JSON.stringify({ type: "call", id: callId, tool, args, deadlineMs: 5000 })
      );
      const message = await queue.next(
        (candidate) => candidate.type === "result" && candidate.id === callId
      );
      expect(message).toMatchObject({ type: "result", id: callId, ok: true });
      expect((message.result as { isError?: boolean }).isError).toBe(true);
      expect(resultText(message)).toBe(
        `Tool "${tool}" is disabled: daemon is running in read-only mode.`
      );
    }
    await waitFor(() => ends.length === blockedCalls.length);
    expect(ends.map((event) => event.status)).toEqual(
      blockedCalls.map(() => "blocked")
    );
    expect(fs.existsSync(path.join(workspace, "new.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(workspace, "note.txt"), "utf8")).toBe("needle\n");

    const allowedCalls: Array<{
      tool: string;
      args: Record<string, unknown>;
      expected: string;
    }> = [
      { tool: "read", args: { path: "note.txt" }, expected: "needle" },
      { tool: "attach_file", args: { path: "note.txt" }, expected: "needle" },
      { tool: "ls", args: { path: "." }, expected: "note.txt" },
      { tool: "find", args: { pattern: "*.txt" }, expected: "note.txt" },
      { tool: "grep", args: { pattern: "needle" }, expected: "note.txt" },
    ];
    for (const { tool, args, expected } of allowedCalls) {
      const callId = `readonly-allowed-${tool}`;
      socket.send(
        JSON.stringify({ type: "call", id: callId, tool, args, deadlineMs: 5000 })
      );
      const message = await queue.next(
        (candidate) => candidate.type === "result" && candidate.id === callId
      );
      expect((message.result as { isError?: boolean }).isError).not.toBe(true);
      expect(resultText(message)).toContain(expected);
    }

    socket.send(
      JSON.stringify({
        type: "call",
        id: "readonly-config",
        tool: "get_config",
        args: {},
        deadlineMs: 5000,
      })
    );
    const configMessage = await queue.next(
      (candidate) => candidate.type === "result" && candidate.id === "readonly-config"
    );
    expect((configMessage.result as { isError?: boolean }).isError).not.toBe(true);
    const config = JSON.parse(resultText(configMessage)) as { readOnly?: boolean };
    expect(config.readOnly).toBe(true);
    await waitFor(() => ends.length === blockedCalls.length + allowedCalls.length + 1);
    expect(
      ends.slice(blockedCalls.length).every((event) => event.status === "ok")
    ).toBe(true);

    daemon.stop();
    await runPromise;
  });

  it("handles wire cancel for an active exec call and tracked process sessions", async () => {
    const origin = await startWelcomeServer();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "shellbri-wire-cancel-"));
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
        id: "call-wire-exec",
        tool: "exec",
        args: { command: "sleep 5", timeoutMs: 10_000, yieldTimeMs: 10_000 },
        deadlineMs: 15_000,
      })
    );
    await waitFor(() => starts.length === 1);
    socket.send(
      JSON.stringify({ type: "cancel", id: "call-wire-exec", reason: "server cancelled" })
    );
    const cancelled = await queue.next(
      (message) => message.type === "result" && message.id === "call-wire-exec"
    );
    expect(resultText(cancelled)).toContain("Cancelled: server cancelled");
    await waitFor(() => ends.length === 1);
    expect(ends[0]).toMatchObject({ callId: "call-wire-exec", status: "error" });

    // An exec that returned a sessionId is tracked and killed by wire cancel.
    socket.send(
      JSON.stringify({
        type: "call",
        id: "call-wire-session",
        tool: "exec",
        args: {
          command: "node -e \"process.stdout.write('started\\n'); setTimeout(() => {}, 10000)\"",
          timeoutMs: 10_000,
          yieldTimeMs: 200,
        },
        deadlineMs: 15_000,
      })
    );
    const sessionResult = await queue.next(
      (message) => message.type === "result" && message.id === "call-wire-session"
    );
    const sessionId = /sessionId=([A-Za-z0-9-]+)/.exec(resultText(sessionResult))?.[1];
    expect(sessionId).toBeDefined();
    const session = getProcessSession(sessionId!);
    expect(session?.running).toBe(true);
    socket.send(
      JSON.stringify({ type: "cancel", id: "call-wire-session", reason: "stop session" })
    );
    await waitFor(() => session !== undefined && !session.running);

    // A start_process session tracked by its call id is also killed by wire cancel.
    socket.send(
      JSON.stringify({
        type: "call",
        id: "call-wire-start",
        tool: "start_process",
        args: { command: "sleep 5" },
        deadlineMs: 5000,
      })
    );
    const startResult = await queue.next(
      (message) => message.type === "result" && message.id === "call-wire-start"
    );
    const startSessionId = /Started process session ([A-Za-z0-9-]+)/.exec(
      resultText(startResult)
    )?.[1];
    expect(startSessionId).toBeDefined();
    const startSession = getProcessSession(startSessionId!);
    expect(startSession?.running).toBe(true);
    socket.send(
      JSON.stringify({ type: "cancel", id: "call-wire-start", reason: "stop process" })
    );
    await waitFor(() => startSession !== undefined && !startSession.running);

    daemon.stop();
    await runPromise;
  });
});
