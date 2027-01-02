import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  attachAuditLog,
  auditLogPath,
  readPortalHistory,
  redactSecrets,
} from "../src/audit.js";
import { configDir } from "../src/config.js";
import { DeviceDaemon } from "../src/daemon.js";
import { DaemonEventBus } from "../src/events.js";
import type { DeviceConfig } from "../src/config.js";
import { WebSocketServer, type WebSocket } from "ws";

const tempDirs: string[] = [];

function withTempConfigHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shellbri-audit-"));
  tempDirs.push(dir);
  vi.stubEnv("XDG_CONFIG_HOME", dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("JSONL audit log", () => {
  it("records one line per completed or blocked call with restrictive permissions", () => {
    withTempConfigHome();
    const bus = new DaemonEventBus();
    const detach = attachAuditLog(bus);

    bus.emit("tool:start", {
      callId: "call-1",
      tool: "exec",
      summary: "printf 'hi'",
      args: { command: "printf 'hi'" },
      startedAt: Date.now(),
    });
    bus.emit("tool:end", {
      callId: "call-1",
      status: "ok",
      durationMs: 42,
      resultPreview: "exit: 0",
      output: "exit: 0\nhi",
    });
    bus.emit("tool:start", {
      callId: "call-2",
      tool: "read",
      summary: "secret.txt",
      args: { path: "secret.txt" },
      startedAt: Date.now(),
    });
    bus.emit("tool:end", {
      callId: "call-2",
      status: "blocked",
      durationMs: 3,
      resultPreview: "Path is blocked by local policy",
    });
    detach();

    // Events after detach must not be written.
    bus.emit("tool:end", {
      callId: "call-3",
      status: "error",
      durationMs: 1,
      resultPreview: "ignored",
    });

    const file = auditLogPath();
    expect(path.dirname(file)).toBe(configDir());
    const lines = fs
      .readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toHaveLength(2);
    expect(Object.keys(lines[0]!).sort()).toEqual([
      "durationMs",
      "status",
      "summary",
      "timestamp",
      "tool",
    ]);
    expect(lines[0]).toMatchObject({
      tool: "exec",
      summary: "printf 'hi'",
      status: "ok",
      durationMs: 42,
    });
    expect(typeof lines[0]!.timestamp).toBe("string");
    expect(lines[1]).toMatchObject({
      tool: "read",
      summary: "secret.txt",
      status: "blocked",
      durationMs: 3,
    });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
  });

  it("never writes raw args, output, or credential values", () => {
    withTempConfigHome();
    const bus = new DaemonEventBus();
    const detach = attachAuditLog(bus);
    bus.emit("tool:start", {
      callId: "call-1",
      tool: "write",
      summary: "notes.txt",
      args: { path: "notes.txt", content: "super-secret-token-value" },
      startedAt: Date.now(),
    });
    bus.emit("tool:end", {
      callId: "call-1",
      status: "ok",
      durationMs: 5,
      resultPreview: "Wrote notes.txt",
      output: "credential-xyz super-secret-token-value",
    });
    detach();

    const raw = fs.readFileSync(auditLogPath(), "utf8");
    expect(raw).not.toContain("super-secret-token-value");
    expect(raw).not.toContain("credential-xyz");
    expect(raw).not.toContain("output");
  });

  it("appends records across multiple runs", () => {
    withTempConfigHome();
    const bus = new DaemonEventBus();
    for (const run of [1, 2]) {
      const detach = attachAuditLog(bus);
      bus.emit("tool:start", {
        callId: `call-${run}`,
        tool: "exec",
        summary: `echo ${run}`,
        args: { command: `echo ${run}` },
        startedAt: Date.now(),
      });
      bus.emit("tool:end", {
        callId: `call-${run}`,
        status: "ok",
        durationMs: 1,
        resultPreview: "exit: 0",
      });
      detach();
    }
    const lines = fs.readFileSync(auditLogPath(), "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines.map((line) => JSON.parse(line).summary)).toEqual(["echo 1", "echo 2"]);
  });

  it("redacts obvious tokens and passwords in summaries and filters history by portalId", () => {
    withTempConfigHome();
    expect(redactSecrets("curl -H 'Authorization: Bearer secret_token_12345' https://api.example.com")).toBe(
      "curl -H 'Authorization: Bearer [REDACTED]' https://api.example.com"
    );
    expect(redactSecrets("API_KEY=sk-1234567890abcdefghij --password mypass123 https://u:pw@host.com")).toBe(
      "API_KEY=[REDACTED] --password [REDACTED] https://u:[REDACTED]@host.com"
    );
    expect(redactSecrets("ghp_1234567890abcdefghijklmnop")).toBe("[REDACTED]");

    const busA = new DaemonEventBus();
    const busB = new DaemonEventBus();
    const detachA = attachAuditLog(busA, { portalId: "portal-a" });
    const detachB = attachAuditLog(busB, { portalId: "portal-b" });

    busA.emit("tool:start", {
      callId: "a1",
      tool: "exec",
      summary: "TOKEN=supersecret123 echo ok",
      args: {},
      startedAt: Date.now(),
    });
    busA.emit("tool:end", { callId: "a1", status: "ok", durationMs: 12, resultPreview: "ok" });

    busB.emit("tool:start", {
      callId: "b1",
      tool: "read",
      summary: "other.txt",
      args: {},
      startedAt: Date.now(),
    });
    busB.emit("tool:end", { callId: "b1", status: "ok", durationMs: 4, resultPreview: "hi" });

    detachA();
    detachB();

    const histA = readPortalHistory("portal-a");
    expect(histA).toHaveLength(1);
    expect(histA[0]!.summary).toBe("TOKEN=[REDACTED] echo ok");
    expect(histA[0]!.summary).not.toContain("supersecret123");

    const histB = readPortalHistory("portal-b");
    expect(histB).toHaveLength(1);
    expect(histB[0]!.summary).toBe("other.txt");
  });

  it("returns portal history after a daemon restart and works in --read-only mode", async () => {
    const dir = withTempConfigHome();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "shellbri-hist-ws-"));
    tempDirs.push(workspace);
    fs.writeFileSync(path.join(workspace, "readme.txt"), "hello\n");
    const logFile = path.join(dir, "audit.jsonl");

    const wss = new WebSocketServer({ port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const address = wss.address();
    if (!address || typeof address === "string") throw new Error("Expected numeric port");

    let activeSocket: WebSocket | null = null;
    const responses = new Map<string, (msg: Record<string, unknown>) => void>();
    let onHello: (() => void) | null = null;

    wss.on("connection", (ws) => {
      activeSocket = ws;
      ws.on("message", (raw) => {
        const text = raw.toString();
        if (text === "ping") {
          ws.send("pong");
          return;
        }
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (msg.type === "hello") {
          ws.send(JSON.stringify({ type: "welcome", serverTime: new Date().toISOString() }));
          onHello?.();
        } else if (msg.type === "result" && typeof msg.id === "string") {
          const resolver = responses.get(msg.id);
          responses.delete(msg.id);
          resolver?.(msg);
        }
      });
    });

    const config: DeviceConfig = {
      origin: `http://127.0.0.1:${address.port}`,
      deviceId: "22222222-2222-4222-8222-222222222222",
      credential: "hist-cred",
      name: "hist-box",
      platform: "linux-x64",
      protocolVersion: 1,
      createdAt: new Date().toISOString(),
      workspaceRoots: [workspace],
    };

    const callTool = (id: string, tool: string, args: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve) => {
        responses.set(id, resolve);
        activeSocket!.send(JSON.stringify({ type: "call", id, tool, args, deadlineMs: 10_000 }));
      });

    try {
      // First daemon run: execute a command and a start_work call, then stop.
      const events1 = new DaemonEventBus();
      const daemon1 = new DeviceDaemon(config, {
        workspaceRoots: [workspace],
        events: events1,
        auditFilePath: logFile,
        log: () => undefined,
        errorLog: () => undefined,
      });
      const detach1 = attachAuditLog(events1, { filePath: logFile, portalId: daemon1.portalId });
      const hello1 = new Promise<void>((resolve) => {
        onHello = resolve;
      });
      const run1 = daemon1.run();
      await hello1;

      const startRes = await callTool("c1", "start_work", { note: "updating docs" });
      const startText = (
        (startRes.result as { content: Array<{ text: string }> }).content[0]?.text ?? ""
      );
      const lockId = /lockId:\s*([a-f0-9]+)/.exec(startText)![1]!;
      await callTool("c2", "exec", { command: "echo secret_output_xyz", lockId });

      // History during run1 includes current busy note, never lockId, and no command output.
      const hist1 = await callTool("c3", "history", {});
      const hist1Text = (hist1.result as { content: Array<{ text: string }> }).content[0]!.text;
      expect(hist1Text).toContain('Busy: "updating docs"');
      expect(hist1Text).toContain("exec");
      expect(hist1Text).not.toContain(lockId);
      expect(hist1Text).not.toContain("secret_output_xyz\n");

      daemon1.stop();
      await run1.catch(() => undefined);
      detach1();

      // Second daemon run (simulating a restart) in --read-only mode: history still shows prior records!
      const events2 = new DaemonEventBus();
      const daemon2 = new DeviceDaemon(config, {
        workspaceRoots: [workspace],
        readOnly: true,
        events: events2,
        auditFilePath: logFile,
        log: () => undefined,
        errorLog: () => undefined,
      });
      const detach2 = attachAuditLog(events2, { filePath: logFile, portalId: daemon2.portalId });
      const hello2 = new Promise<void>((resolve) => {
        onHello = resolve;
      });
      const run2 = daemon2.run();
      await hello2;

      const hist2 = await callTool("c4", "history", { limit: 10 });
      const hist2Res = hist2.result as { isError?: boolean; content: Array<{ text: string }> };
      expect(hist2Res.isError).not.toBe(true);
      const hist2Text = hist2Res.content[0]!.text;
      expect(hist2Text).toContain("Busy: none");
      expect(hist2Text).toContain("start_work");
      expect(hist2Text).toContain("exec");
      expect(hist2Text).not.toContain(lockId);

      daemon2.stop();
      await run2.catch(() => undefined);
      detach2();
    } finally {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });
});

describe("history tail read", () => {
  it("reads only the end of a large log", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shellbri-tail-"));
    const file = path.join(dir, "audit.jsonl");
    const line = (portalId: string, summary: string): string =>
      `${JSON.stringify({ timestamp: "t", portalId, tool: "exec", summary, status: "ok", durationMs: 1 })}\n`;
    fs.writeFileSync(file, line("mine", "too old") + line("other", "x".repeat(1000)).repeat(1500) + line("mine", "recent"));
    expect(readPortalHistory("mine", 20, file).map((r) => r.summary)).toEqual(["recent"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
