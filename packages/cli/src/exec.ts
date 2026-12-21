import {
  textToolResult,
  type DeviceToolResult,
  type ExecArgs,
} from "@shellbri/protocol";
import {
  killProcessSession,
  removeProcessSession,
  startProcessSession,
  waitForSessionExit,
} from "./process-sessions.js";
import { checkCommand } from "./policy.js";
import { DEFAULT_MAX_BYTES, truncateHead } from "./truncate.js";
import { resolveCwd, resolveWorkspaceRoots } from "./workspace.js";

export { resolveWorkspaceRoots };

const KILL_GRACE_MS = 2_000;
const DEFAULT_YIELD_MS = 10_000;

export interface ExecOptions {
  workspaceRoots: string[];
  /** Kill budget for the command. */
  timeoutMs: number;
  /** Aborted on cancellation or daemon shutdown. */
  signal: AbortSignal;
  getCancelReason: () => string | undefined;
  /** Regex patterns refused by local policy. */
  blockedCommands?: string[];
}

/**
 * Runs a shell command. Waits up to yieldTimeMs for it to finish; if it is
 * still running, returns a sessionId for read_process/send_input/stop_process.
 * Full output is spooled to a file; the returned text is bounded.
 */
export async function runExec(args: ExecArgs, options: ExecOptions): Promise<DeviceToolResult> {
  if (options.signal.aborted) {
    return textToolResult(`Cancelled: ${options.getCancelReason() ?? "requested"}`, true);
  }

  const blocked = checkCommand(options.blockedCommands ?? [], args.command);
  if (blocked !== null) {
    return textToolResult(
      `Blocked by local policy: ${blocked}. Adjust SHELLBRI_BLOCKED_COMMANDS if this is intentional.`,
      true
    );
  }

  const cwdResult = resolveCwd(options.workspaceRoots, args.cwd);
  if (!cwdResult.ok) return textToolResult(cwdResult.message, true);

  const session = startProcessSession(args.command, cwdResult.cwd);
  const timeoutMs = Math.max(100, Math.min(args.timeoutMs ?? options.timeoutMs, options.timeoutMs));
  const yieldMs = Math.max(100, args.yieldTimeMs ?? DEFAULT_YIELD_MS);
  // If the kill budget is shorter than the yield window, wait for the timeout
  // kill and the process exit so the caller gets a final result, not a session.
  const waitMs = yieldMs >= timeoutMs ? timeoutMs + KILL_GRACE_MS + 500 : yieldMs;

  let timedOut = false;
  let cancelled = false;
  let killTimer: NodeJS.Timeout | undefined;

  const terminate = (): void => {
    killProcessSession(session, "SIGTERM");
    killTimer = setTimeout(() => killProcessSession(session, "SIGKILL"), KILL_GRACE_MS);
    killTimer.unref?.();
  };

  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    session.timedOut = true;
    terminate();
  }, timeoutMs);
  timeoutTimer.unref?.();

  const onAbort = (): void => {
    cancelled = true;
    terminate();
  };
  options.signal.addEventListener("abort", onAbort, { once: true });

  await waitForSessionExit(session, waitMs);

  if (session.running && timedOut) {
    killProcessSession(session, "SIGKILL");
    await waitForSessionExit(session, 500);
  }

  if (session.running) {
    // Leave the timeout timer armed so a background command still gets killed
    // at its budget; the caller can page output with read_process.
    options.signal.removeEventListener("abort", onAbort);
    const truncated = truncateHead(session.output, { maxBytes: DEFAULT_MAX_BYTES });
    const body = truncated.firstLineExceedsLimit
      ? session.output.slice(0, DEFAULT_MAX_BYTES)
      : truncated.content;
    return textToolResult(
      `Command is still running (sessionId=${session.id}).\n` +
        `Use read_process with sessionId=${session.id} to read output, send_input to write stdin, ` +
        `stop_process to stop it.\nFull output log: ${session.spoolPath}\n\n${body}` +
        (truncated.truncated || truncated.firstLineExceedsLimit
          ? `\n\n[output truncated; full log: ${session.spoolPath}]`
          : "")
    );
  }

  clearTimeout(timeoutTimer);
  if (killTimer !== undefined) clearTimeout(killTimer);
  options.signal.removeEventListener("abort", onAbort);
  removeProcessSession(session.id);

  const truncated = truncateHead(session.output, { maxBytes: DEFAULT_MAX_BYTES });
  const lines: string[] = [];
  const exit =
    session.exitCode !== null
      ? String(session.exitCode)
      : session.signal !== null
        ? `signal ${session.signal}`
        : "unknown";
  lines.push(`exit: ${exit}`);
  if (timedOut) lines.push(`Timed out after ${timeoutMs} ms; process terminated.`);
  if (cancelled) lines.push(`Cancelled: ${options.getCancelReason() ?? "requested"}`);
  if (truncated.firstLineExceedsLimit) {
    lines.push(session.output.slice(0, DEFAULT_MAX_BYTES));
    lines.push(`[output truncated; full log: ${session.spoolPath}]`);
  } else if (truncated.content.length > 0) {
    lines.push(truncated.content);
    if (truncated.truncated) lines.push(`[output truncated; full log: ${session.spoolPath}]`);
  } else if (!timedOut && !cancelled) {
    lines.push("(no output)");
  }

  const isError =
    timedOut || cancelled || session.exitCode !== 0 || session.signal !== null;
  return textToolResult(lines.join("\n"), isError);
}
