import {
  textToolResult,
  type DeviceToolResult,
  type ExecArgs,
} from "@shellbri/protocol";
import {
  ProcessSessionLimitError,
  killProcessSession,
  readSessionTail,
  removeProcessSession,
  startProcessSession,
  subscribeProcessOutput,
  waitForSessionExit,
  type ProcessSession,
} from "./process-sessions.js";
import { checkCommand } from "./policy.js";
import { DEFAULT_MAX_BYTES, truncateTail, type Truncation } from "./truncate.js";
import { resolveCwd, resolveWorkspaceRoots } from "./workspace.js";

export { resolveWorkspaceRoots };

const KILL_GRACE_MS = 2_000;
const DEFAULT_YIELD_MS = 10_000;
// Read enough tail bytes that truncateTail still sees an over-budget result
// and can keep the final lines for the default line/byte caps.
const SPOOL_TAIL_READ_BYTES = DEFAULT_MAX_BYTES * 2;

export interface ExecOptions {
  workspaceRoots: string[];
  /** Kill budget for the command. */
  timeoutMs: number;
  /** Aborted on cancellation or daemon shutdown. */
  signal: AbortSignal;
  getCancelReason: () => string | undefined;
  /** Regex patterns refused by local policy. */
  blockedCommands?: string[];
  /** Live output callback for an in-flight exec call. */
  onOutput?: (chunk: string) => void;
}

function earlierOutputNotice(
  truncated: Truncation,
  spoolPath: string,
  fromSpool: boolean
): string {
  const count = fromSpool
    ? `showing last ${truncated.outputLines} lines`
    : `showing last ${truncated.outputLines} of ${truncated.totalLines} lines`;
  return `[earlier output truncated; ${count}; full log: ${spoolPath}]`;
}

/**
 * Runs a shell command. Waits up to yieldTimeMs for it to finish; if it is
 * still running, returns a sessionId for read_process/send_input/stop_process.
 * Full output is spooled to a file; the returned text is bounded to the tail.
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

  let session: ProcessSession;
  try {
    session = startProcessSession(args.command, cwdResult.cwd);
  } catch (error) {
    if (error instanceof ProcessSessionLimitError) {
      return textToolResult(
        `${error.message} Use list_sessions to find one to stop, then retry.`,
        true
      );
    }
    throw error;
  }

  const unsubscribeOutput = options.onOutput
    ? subscribeProcessOutput(session, options.onOutput)
    : undefined;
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
    unsubscribeOutput?.();
    const outputTail = await readSessionTail(session, SPOOL_TAIL_READ_BYTES);
    const truncated = truncateTail(outputTail, { maxBytes: DEFAULT_MAX_BYTES });
    return textToolResult(
      `Command is still running (sessionId=${session.id}).\n` +
        `Use read_process with sessionId=${session.id} to read output, send_input to write stdin, ` +
        `stop_process to stop it.\nFull output log: ${session.spoolPath}\n\n${truncated.content}` +
        (truncated.truncated
          ? `\n\n${earlierOutputNotice(truncated, session.spoolPath, session.truncated)}`
          : "")
    );
  }

  clearTimeout(timeoutTimer);
  if (killTimer !== undefined) clearTimeout(killTimer);
  options.signal.removeEventListener("abort", onAbort);
  unsubscribeOutput?.();
  removeProcessSession(session.id);

  const outputTail = await readSessionTail(session, SPOOL_TAIL_READ_BYTES);
  const truncated = truncateTail(outputTail, { maxBytes: DEFAULT_MAX_BYTES });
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
  if (truncated.content.length > 0) {
    lines.push(truncated.content);
    if (truncated.truncated) {
      lines.push(earlierOutputNotice(truncated, session.spoolPath, session.truncated));
    }
  } else if (!timedOut && !cancelled) {
    lines.push("(no output)");
  }

  const isError =
    timedOut || cancelled || session.exitCode !== 0 || session.signal !== null;
  return textToolResult(lines.join("\n"), isError);
}
