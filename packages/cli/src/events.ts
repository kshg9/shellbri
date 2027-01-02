export type WsStatus = "connecting" | "online" | "reconnecting" | "offline";
export type ToolStatus = "ok" | "error" | "blocked";

export interface DeviceInfo {
  id: string;
  name: string;
  origin: string;
  platform: string;
}

export interface WsStatusEvent {
  status: WsStatus;
  device: DeviceInfo;
}

export interface ToolStartEvent {
  callId: string;
  tool: string;
  summary: string;
  args: Record<string, unknown>;
  startedAt: number;
}

export interface ToolOutputEvent {
  callId: string;
  /** Bounded rolling tail of output produced so far. */
  output: string;
  /** Total output lines observed (including lines that rolled out of the buffer). */
  totalLines: number;
}

export interface ToolEndEvent {
  callId: string;
  status: ToolStatus;
  durationMs: number;
  resultPreview: string;
  diff?: string;
  output?: string;
  exitCode?: number;
  exitLabel?: string;
}

export interface DaemonPausedEvent {
  paused: boolean;
}

export interface DaemonEventMap {
  "ws:status": WsStatusEvent;
  "tool:start": ToolStartEvent;
  "tool:output": ToolOutputEvent;
  "tool:end": ToolEndEvent;
  "daemon:paused": DaemonPausedEvent;
}

export type DaemonEventName = keyof DaemonEventMap;
type Listener<K extends DaemonEventName> = (event: DaemonEventMap[K]) => void;

/** Small typed event bus so daemon transport/tool code stays decoupled from UI and logging. */
export class DaemonEventBus {
  private readonly listeners = new Map<DaemonEventName, Set<(event: unknown) => void>>();

  on<K extends DaemonEventName>(event: K, listener: Listener<K>): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener as (event: unknown) => void);
    return () => this.off(event, listener);
  }

  off<K extends DaemonEventName>(event: K, listener: Listener<K>): void {
    const set = this.listeners.get(event);
    if (!set) return;
    set.delete(listener as (event: unknown) => void);
    if (set.size === 0) this.listeners.delete(event);
  }

  emit<K extends DaemonEventName>(event: K, payload: DaemonEventMap[K]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const listener of [...set]) {
      try {
        (listener as Listener<K>)(payload);
      } catch {
        // Event consumers (TUI, audit log) must never break the daemon transport.
      }
    }
  }
}

export function asArgsRecord(args: unknown): Record<string, unknown> {
  if (args !== null && typeof args === "object" && !Array.isArray(args)) {
    return args as Record<string, unknown>;
  }
  return {};
}

function stringArg(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

/** One-line human summary of a tool call for the TUI and audit log. */
export function summarizeToolCall(tool: string, args: unknown): string {
  const record = asArgsRecord(args);
  switch (tool) {
    case "exec":
    case "start_process":
      return stringArg(record, "command") ?? "";
    case "read":
      if (Array.isArray(record.files)) {
        return record.files.map((file) => stringArg(asArgsRecord(file), "path") ?? "?").join(", ");
      }
      return stringArg(record, "path") ?? ".";
    case "write":
    case "edit":
    case "ls":
      return stringArg(record, "path") ?? ".";
    case "attach_file":
      return stringArg(record, "path") ?? "";
    case "find": {
      const pattern = stringArg(record, "pattern") ?? "";
      const root = stringArg(record, "searchRoot");
      return root ? `${pattern} in ${root}` : pattern;
    }
    case "grep": {
      const pattern = stringArg(record, "pattern") ?? "";
      const root = stringArg(record, "path");
      return root ? `${pattern} in ${root}` : pattern;
    }
    case "get_more_results":
    case "stop_search":
    case "read_process":
    case "send_input":
    case "stop_process":
      return stringArg(record, "sessionId") ?? "";
    case "get_config":
      return "";
    case "start_work":
      return stringArg(record, "note") ?? "";
    case "finish_work":
      return record.force === true ? "force" : "";
    case "history":
      return typeof record.limit === "number" ? `limit=${record.limit}` : "";
    default:
      return "";
  }
}
