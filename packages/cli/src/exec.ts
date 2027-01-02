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
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead, truncateTail } from "./truncate.js";
import { resolveCwd, resolveWorkspaceRoots } from "./workspace.js";

export { resolveWorkspaceRoots };

const KILL_GRACE_MS = 2_000;
const DEFAULT_YIELD_MS = 10_000;
// Read enough tail bytes that truncateTail still sees an over-budget result
// and can keep the final lines for the default line/byte caps.
const SPOOL_TAIL_READ_BYTES = DEFAULT_MAX_BYTES * 2;
// Over-budget output keeps both ends: setup errors show up early, failures last.
const HEAD_MAX_LINES = DEFAULT_MAX_LINES / 5;
const HEAD_MAX_BYTES = DEFAULT_MAX_BYTES / 5;

export interface ExecOptions {
  workspaceRoots: string[];
  /** Device and portal ids, used to tag generated session ids for portal routing. */
  deviceId?: string;
  portalId?: string;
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

/** Bounds output to its head and tail, pointing at read_process for the middle. */
async function boundOutput(
  session: ProcessSession
): Promise<{ text: string; truncated: boolean }> {
  // Until the in-memory cap is hit, session.output is the complete output.
  const whole = truncateHead(session.output);
  if (!session.truncated && !whole.truncated) return { text: session.output, truncated: false };

  const head = truncateHead(session.output, { maxLines: HEAD_MAX_LINES, maxBytes: HEAD_MAX_BYTES });
  const tail = truncateTail(await readSessionTail(session, SPOOL_TAIL_READ_BYTES), {
    maxLines: DEFAULT_MAX_LINES - HEAD_MAX_LINES,
    maxBytes: DEFAULT_MAX_BYTES - HEAD_MAX_BYTES,
  });
  const cursor = head.content.length > 0 ? head.content.length + 1 : 0;
  const omitted = session.truncated
    ? "output"
    : `${Math.max(0, whole.totalLines - head.outputLines - tail.outputLines)} lines`;
  const total = session.truncated ? "" : ` of ${whole.totalLines}`;
  const text = [
    head.content,
    `[... ${omitted} omitted; call read_process with sessionId=${session.id} cursor=${cursor} to read on ...]`,
    tail.content,
    `[output truncated; showing first ${head.outputLines} and last ${tail.outputLines}${total} lines; ` +
      `sessionId=${session.id}; full log: ${session.spoolPath}]`,
  ]
    .filter((part) => part.length > 0)
    .join("\n");
  return { text, truncated: true };
}

/**
 * Runs a shell command. Waits up to yieldTimeMs for it to finish; if it is
 * still running, returns a sessionId for read_process/send_input/stop_process.
 * Full output is spooled to a file; the returned text is bounded to head and tail.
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
    session = startProcessSession(args.command, cwdResult.cwd, {
      deviceId: options.deviceId,
      portalId: options.portalId,
    });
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
    const output = await boundOutput(session);
    return textToolResult(
      `Command is still running (sessionId=${session.id}).\n` +
        `Use read_process with sessionId=${session.id} to read output, send_input to write stdin, ` +
        `stop_process to stop it.\nFull output log: ${session.spoolPath}\n\n${output.text}`
    );
  }

  clearTimeout(timeoutTimer);
  if (killTimer !== undefined) clearTimeout(killTimer);
  options.signal.removeEventListener("abort", onAbort);
  unsubscribeOutput?.();
  const output = await boundOutput(session);
  // A truncated session stays readable by read_process until it expires.
  if (!output.truncated) removeProcessSession(session.id);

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
  if (output.text.length > 0) {
    lines.push(output.text);
  } else if (!timedOut && !cancelled) {
    lines.push("(no output)");
  }

  const isError =
    timedOut || cancelled || session.exitCode !== 0 || session.signal !== null;
  return textToolResult(lines.join("\n"), isError);
}
