import fs from "node:fs";
import path from "node:path";
import { configDir } from "./config.js";
import type { DaemonEventBus, ToolStatus } from "./events.js";

export const DEFAULT_HISTORY_LIMIT = 20;
export const MAX_HISTORY_LIMIT = 100;
/** History reads only this much from the end of the log, which grows without bound. */
export const HISTORY_READ_BYTES = 1024 * 1024;

export interface AuditRecord {
  timestamp: string;
  portalId?: string;
  tool: string;
  summary: string;
  status: ToolStatus;
  durationMs: number;
}

export interface AttachAuditOptions {
  filePath?: string;
  portalId?: string;
}

const REDACTED = "[REDACTED]";

/**
 * Redacts obvious tokens, API keys, passwords, and embedded URL credentials
 * from one-line tool summaries before writing or returning history.
 */
export function redactSecrets(text: string): string {
  if (!text) return text;
  let out = text;

  // Authorization header / Bearer & Basic tokens.
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, `$1 ${REDACTED}`);

  // Embedded credentials in URLs: scheme://user:password@host
  out = out.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, `$1$2:${REDACTED}@`);

  // Well-known secret token prefixes and JWTs.
  out = out.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, REDACTED);
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, REDACTED);
  out = out.replace(/\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, REDACTED);
  out = out.replace(/\b(?:pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, REDACTED);
  out = out.replace(/\bAKIA[0-9A-Z]{16}\b/g, REDACTED);
  out = out.replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, REDACTED);
  out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, REDACTED);
  out = out.replace(/\b(?:npm|hf)_[A-Za-z0-9]{16,}\b/g, REDACTED);
  out = out.replace(/\bpypi-[A-Za-z0-9_-]{16,}\b/g, REDACTED);
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, REDACTED);

  // Environment / key-value assignments with secret-looking variable names.
  out = out.replace(
    /\b([A-Za-z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_KEY|APIKEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL|AUTH_KEY|CLIENT_SECRET)[A-Za-z0-9_]*)(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s"'&;]+)/gi,
    `$1$2${REDACTED}`
  );

  // Long CLI flags for passwords/tokens/secrets: --password foo or --token=bar.
  out = out.replace(
    /(--(?:password|passwd|pass|token|api-key|apikey|secret|auth-token|access-token|client-secret))(=|\s+)("[^"]*"|'[^']*'|[^\s"']+)/gi,
    `$1$2${REDACTED}`
  );

  return out;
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
  const safeRecord: AuditRecord = {
    ...record,
    summary: redactSecrets(record.summary),
  };
  fs.appendFileSync(filePath, `${JSON.stringify(safeRecord)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Best effort on platforms that do not support POSIX modes.
  }
}

/** The last `maxBytes` of a file, starting at a line boundary. */
function readLogTail(filePath: string, maxBytes: number): string {
  const fd = fs.openSync(filePath, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    const bytesRead = fs.readSync(fd, buffer, 0, length, size - length);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    // A cut first line is incomplete JSON; drop it.
    return size > length ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Reads the last `limit` audit records (default 20, max 100) for a given portal
 * from `audit.jsonl`, redacting obvious secrets in summaries.
 */
export function readPortalHistory(
  portalId: string,
  limit = DEFAULT_HISTORY_LIMIT,
  filePath = auditLogPath()
): AuditRecord[] {
  const capped = Math.max(1, Math.min(MAX_HISTORY_LIMIT, Math.floor(limit)));
  let raw: string;
  try {
    raw = readLogTail(filePath, HISTORY_READ_BYTES);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const matched: AuditRecord[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    const obj = parsed as Record<string, unknown>;
    if (obj.portalId !== portalId) continue;
    if (
      typeof obj.timestamp !== "string" ||
      typeof obj.tool !== "string" ||
      typeof obj.summary !== "string" ||
      (obj.status !== "ok" && obj.status !== "error" && obj.status !== "blocked") ||
      typeof obj.durationMs !== "number"
    ) {
      continue;
    }
    matched.push({
      timestamp: obj.timestamp,
      portalId,
      tool: obj.tool,
      summary: redactSecrets(obj.summary),
      status: obj.status,
      durationMs: obj.durationMs,
    });
  }

  return matched.length > capped ? matched.slice(matched.length - capped) : matched;
}

/**
 * Subscribes to daemon events and records one line per completed/blocked tool call.
 * Returns a detach function. Raw args and tool output are never written to disk.
 */
export function attachAuditLog(
  bus: DaemonEventBus,
  filePathOrOptions?: string | AttachAuditOptions
): () => void {
  const options: AttachAuditOptions =
    typeof filePathOrOptions === "string"
      ? { filePath: filePathOrOptions }
      : (filePathOrOptions ?? {});
  const pending = new Map<string, { tool: string; summary: string }>();
  const target = (): string => options.filePath ?? auditLogPath();

  const offStart = bus.on("tool:start", (event) => {
    pending.set(event.callId, { tool: event.tool, summary: event.summary });
  });
  const offEnd = bus.on("tool:end", (event) => {
    const started = pending.get(event.callId);
    pending.delete(event.callId);
    const record: AuditRecord = {
      timestamp: new Date().toISOString(),
      ...(options.portalId !== undefined ? { portalId: options.portalId } : {}),
      tool: started?.tool ?? "unknown",
      summary: redactSecrets(started?.summary ?? ""),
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
