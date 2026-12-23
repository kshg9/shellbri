import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachAuditLog, auditLogPath } from "../src/audit.js";
import { configDir } from "../src/config.js";
import { DaemonEventBus } from "../src/events.js";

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
});
