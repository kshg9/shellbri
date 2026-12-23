import fs from "node:fs";
import path from "node:path";
import { configDir } from "./config.js";
import type { DaemonEventBus, ToolStatus } from "./events.js";

export interface AuditRecord {
  timestamp: string;
  tool: string;
  summary: string;
  status: ToolStatus;
  durationMs: number;
}

/** JSONL audit log lives next to device.json in the shellbri config directory. */
export function auditLogPath(): string {
  return path.join(configDir(), "audit.jsonl");
}

/** Appends one JSONL record, creating the config directory with restrictive modes. */
export function appendAuditRecord(record: AuditRecord, filePath = auditLogPath()): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Best effort on platforms that do not support POSIX modes.
  }
  fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Best effort on platforms that do not support POSIX modes.
  }
}

/**
 * Subscribes to daemon events and records one line per completed/blocked tool call.
 * Returns a detach function. Raw args and tool output are never written to disk.
 */
export function attachAuditLog(bus: DaemonEventBus, filePath?: string): () => void {
  const pending = new Map<string, { tool: string; summary: string }>();
  const target = (): string => filePath ?? auditLogPath();

  const offStart = bus.on("tool:start", (event) => {
    pending.set(event.callId, { tool: event.tool, summary: event.summary });
  });
  const offEnd = bus.on("tool:end", (event) => {
    const started = pending.get(event.callId);
    pending.delete(event.callId);
    const record: AuditRecord = {
      timestamp: new Date().toISOString(),
      tool: started?.tool ?? "unknown",
      summary: started?.summary ?? "",
      status: event.status,
      durationMs: event.durationMs,
    };
    try {
      appendAuditRecord(record, target());
    } catch {
      // Audit logging is best effort and must never break the daemon or TUI.
    }
  });

  return () => {
    offStart();
    offEnd();
    pending.clear();
  };
}
