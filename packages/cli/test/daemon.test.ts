import type { AddressInfo } from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { FatalDaemonError, DeviceDaemon } from "../src/daemon.js";
import type { DeviceConfig } from "../src/config.js";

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

function nextMessage(socket: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const onMessage = (data: WebSocket.RawData): void => {
      cleanup();
      try {
        resolve(JSON.parse(data.toString()) as Record<string, unknown>);
      } catch (error) {
        reject(error);
      }
    };
    const onClose = (): void => {
      cleanup();
      reject(new Error("socket closed while waiting for a message"));
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const cleanup = (): void => {
      socket.off("message", onMessage);
      socket.off("close", onClose);
      socket.off("error", onError);
    };
    socket.on("message", onMessage);
    socket.once("close", onClose);
    socket.once("error", onError);
  });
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

/** Waits until `predicate` returns true, failing after the timeout. */
async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("DeviceDaemon", () => {
  it("connects, sends hello, answers ping, runs exec, and reconnects", async () => {
    const hellos: Array<Record<string, unknown>> = [];
    const origin = await startServer((socket) => {
      socket.on("message", (data) => {
        const msg = JSON.parse(data.toString()) as Record<string, unknown>;
        if (msg.type === "hello") hellos.push(msg);
        if (msg.type === "hello") {
          socket.send(
            JSON.stringify({ type: "welcome", protocolVersion: 1, serverTime: new Date().toISOString() })
          );
        }
      });
    });

    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "shellbri-daemon-"));
    tempDirs.push(workspace);
    const daemon = new DeviceDaemon(deviceConfig(origin, [workspace]), {
      workspaceRoots: [workspace],
      reconnectBaseMs: 20,
      reconnectMaxMs: 100,
      debug: false,
      log: () => undefined,
      errorLog: () => undefined,
    });

    const runPromise = daemon.run().then(
      () => ({ fatal: false, message: "" }),
      (error: unknown) => ({ fatal: error instanceof FatalDaemonError, message: String(error) })
    );

    await waitFor(() => hellos.length === 1);
    expect(hellos[0]).toMatchObject({
      type: "hello",
      protocolVersion: 1,
      deviceId: "device-123",
      name: "test device",
      platform: "linux-x64",
      arch: process.arch,
    });
    const capabilities = hellos[0]?.capabilities as string[] | undefined;
    expect(capabilities).toContain("exec");
    expect(capabilities).toContain("read");
    expect(capabilities).toContain("grep");

    // The daemon answers application heartbeats.
    const first = sockets[0]!;
    first.send(JSON.stringify({ type: "ping", id: "ping-1" }));
    expect(await nextMessage(first)).toEqual({ type: "pong", id: "ping-1" });

    // A tool call is executed locally and the result is reported.
    first.send(
      JSON.stringify({
        type: "call",
        id: "call-1",
        tool: "exec",
        args: { command: "printf 'hi'" },
        deadlineMs: 5000,
      })
    );
    const result = await nextMessage(first);
    expect(result).toMatchObject({ type: "result", id: "call-1", ok: true });
    const text = (result.result as { content: Array<{ text: string }> }).content
      .map((part) => part.text)
      .join("\n");
    expect(text).toContain("hi");

    // The write tool creates a file; the read tool returns it.
    first.send(
      JSON.stringify({
        type: "call",
        id: "call-2",
        tool: "write",
        args: { path: "notes.txt", content: "one\ntwo\n" },
        deadlineMs: 5000,
      })
    );
    const written = await nextMessage(first);
    expect(written).toMatchObject({ type: "result", id: "call-2", ok: true });

    first.send(
      JSON.stringify({
        type: "call",
        id: "call-3",
        tool: "read",
        args: { path: "notes.txt" },
        deadlineMs: 5000,
      })
    );
    const read = await nextMessage(first);
    const readText = (read.result as { content: Array<{ text: string }> }).content
      .map((part) => part.text)
      .join("\n");
    expect(readText).toContain("2: two");
    expect(fs.existsSync(path.join(workspace, "notes.txt"))).toBe(true);

    // The find tool runs fd and returns a result page.
    first.send(
      JSON.stringify({
        type: "call",
        id: "call-4",
        tool: "find",
        args: { pattern: "*.txt" },
        deadlineMs: 5000,
      })
    );
    const found = await nextMessage(first);
    const foundText = (found.result as { content: Array<{ text: string }> }).content
      .map((part) => part.text)
      .join("\n");
    expect(foundText).toContain("notes.txt");

    // A dropped connection is retried with a fresh hello.
    first.terminate();
    await waitFor(() => hellos.length === 2);
    expect(sockets.length).toBeGreaterThanOrEqual(2);

    // Closing with the revoked code stops the daemon fatally.
    const second = sockets[sockets.length - 1]!;
    second.close(4001, "Device was revoked");
    const outcome = await runPromise;
    expect(outcome.fatal).toBe(true);
    expect(outcome.message).toContain("revoked");
  });
});
