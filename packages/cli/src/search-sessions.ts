// Session-based find/grep: fd and rg run once, a bounded first page is returned,
// and the remaining lines are paged through get_more_results by session id.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  findPathsSchema,
  formatPortalSessionId,
  grepFilesSchema,
  textToolResult,
  type DeviceToolResult,
} from "@shellbri/protocol";
import { DEFAULT_MAX_BYTES, errorResult, truncateHead } from "./truncate.js";
import type { FsToolContext } from "./fs-tools.js";

const SESSION_TTL_MS = 10 * 60 * 1000;
const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 1_000;
const MAX_SESSIONS = 32;
const EXEC_TIMEOUT_MS = 30_000;
const SEARCH_RESULT_LIMIT = 1_000;

interface SearchSession {
  id: string;
  kind: "find" | "grep";
  lines: string[];
  offset: number;
  label: string;
  expiresAt: number;
}

const sessions = new Map<string, SearchSession>();

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Remove expired sessions, then the oldest, until the cap is respected. */
function pruneSessions(now: number): void {
  for (const [id, session] of sessions) {
    if (session.expiresAt <= now) sessions.delete(id);
  }
  while (sessions.size > MAX_SESSIONS) {
    let oldestId: string | undefined;
    let oldestAt = Number.POSITIVE_INFINITY;
    for (const [id, session] of sessions) {
      if (session.expiresAt < oldestAt) {
        oldestAt = session.expiresAt;
        oldestId = id;
      }
    }
    if (oldestId === undefined) break;
    sessions.delete(oldestId);
  }
}

function registerSession(
  kind: "find" | "grep",
  lines: string[],
  label: string,
  scope?: { deviceId?: string | undefined; portalId?: string | undefined }
): { sessionId: string; session: SearchSession } {
  const rawId = crypto.randomUUID();
  const id =
    scope?.deviceId && scope?.portalId
      ? formatPortalSessionId(scope.deviceId, scope.portalId, rawId)
      : rawId;
  const session: SearchSession = {
    id,
    kind,
    lines,
    offset: 0,
    label,
    expiresAt: Date.now() + SESSION_TTL_MS,
  };
  pruneSessions(session.expiresAt - SESSION_TTL_MS);
  sessions.set(session.id, session);
  return { sessionId: session.id, session };
}

/** Spawn a process and resolve with stdout/stderr, or reject on spawn failure. */
function runBinary(
  command: string,
  args: string[],
  options: { cwd?: string } = {}
): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer | string) => {
      outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      errChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    let settled = false;
    const settle = (
      code: number | null,
      signal: NodeJS.Signals | null,
      error?: Error
    ): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stdout = Buffer.concat(outChunks).toString("utf8");
      stderr = Buffer.concat(errChunks).toString("utf8");
      if (error) reject(error);
      else resolve({ code, signal, stdout, stderr });
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, EXEC_TIMEOUT_MS);
    timer.unref?.();
    child.once("error", (error) => settle(null, null, error));
    child.once("close", (code, signal) => settle(code, signal));
  });
}

async function binaryExists(name: string): Promise<boolean> {
  const locator = process.platform === "win32" ? "where" : "which";
  try {
    const result = await runBinary(locator, [name]);
    return result.code === 0;
  } catch {
    return false;
  }
}

/** Resolve a search root against the primary workspace, real-path it, and confine it. */
function resolveRoot(
  ctx: FsToolContext,
  input: string | undefined
): { ok: true; root: string } | { ok: false; message: string } {
  const primary = ctx.workspaceRoots[0];
  if (primary === undefined) {
    return { ok: false, message: "No workspace root is configured." };
  }
  const candidate = path.resolve(primary, input ?? ".");
  let real: string;
  try {
    real = fs.realpathSync(candidate);
  } catch {
    return { ok: false, message: `Search root does not exist: ${candidate}` };
  }
  if (!fs.statSync(real).isDirectory()) {
    return { ok: false, message: `Search root is not a directory: ${real}` };
  }
  const allowed = ctx.workspaceRoots.some((root) => {
    const relative = path.relative(root, real);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  });
  if (!allowed) {
    return {
      ok: false,
      message: `Search root must be inside a workspace root (${ctx.workspaceRoots.join(", ")}): ${real}`,
    };
  }
  if ((ctx.blockedPaths ?? []).some((blocked) => {
    const relative = path.relative(blocked, real);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  })) {
    return { ok: false, message: `Search root is blocked by local policy: ${real}` };
  }
  return { ok: true, root: real };
}

/** Blocked directories nested inside root, expressed as POSIX relative paths. */
function blockedRelativeExcludes(root: string, blockedPaths?: string[]): string[] {
  const excludes: string[] = [];
  for (const blocked of blockedPaths ?? []) {
    const relative = path.relative(root, blocked);
    if (relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)) {
      excludes.push(relative.split(path.sep).join("/"));
    }
  }
  return excludes;
}

function isWithinBlocked(target: string, blockedPaths?: string[]): boolean {
  return (blockedPaths ?? []).some((blocked) => {
    const relative = path.relative(blocked, target);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  });
}

/** Build one page, truncating its joined lines to the shared byte budget. */
function renderPage(text: string): string {
  const truncated = truncateHead(text, { maxBytes: DEFAULT_MAX_BYTES });
  const body = truncated.content;
  return truncated.firstLineExceedsLimit
    ? `${body}\n\n[First result exceeds the ${DEFAULT_MAX_BYTES}-byte output limit; narrow the search.]`
    : body + (truncated.truncated ? `\n\n[Output truncated by the ${DEFAULT_MAX_BYTES}-byte limit; call get_more_results with the sessionId for the next page.]` : "");
}

/** Turn a list of result lines into either a "no matches" result or a session page. */
function pageResult(
  kind: "find" | "grep",
  lines: string[],
  label: string,
  length: number,
  scope?: { deviceId?: string | undefined; portalId?: string | undefined }
): DeviceToolResult {
  if (lines.length === 0) return textToolResult("No matches found");
  const { session, sessionId } = registerSession(kind, lines, label, scope);
  const size = Math.min(Math.max(1, Math.floor(length)), MAX_PAGE_SIZE);
  const pageLines = lines.slice(session.offset, session.offset + size);
  session.offset += pageLines.length;
  const more = lines.length - session.offset;
  let text = renderPage(pageLines.join("\n"));
  if (more > 0) {
    text += `\n\n[${more} more results. Use get_more_results with sessionId=${sessionId} to continue.]`;
  } else {
    sessions.delete(sessionId);
  }
  return textToolResult(`${label}\n\n${text}`);
}

/** Start a session-based find using fd. */
export async function startFind(
  args: z.infer<typeof findPathsSchema>,
  ctx: FsToolContext
): Promise<DeviceToolResult> {
  if (!(await binaryExists("fd"))) {
    return errorResult(
      "fd is required for find but was not found on PATH.",
      "Install: brew install fd (macOS), apt install fd-find (Debian/Ubuntu), or see https://github.com/sharkdp/fd."
    );
  }

  const resolved = resolveRoot(ctx, args.searchRoot);
  if (!resolved.ok) return errorResult(resolved.message);
  const { root } = resolved;

  const raw = args.pattern.replace(/^(?:\.\/)+/, "");
  const hasGlob = /[*?{}[\]]/.test(raw);
  const isPathPattern = raw.includes("/");
  const glob = hasGlob ? raw : `*${raw}*`;
  const limit = Math.max(1, SEARCH_RESULT_LIMIT);
  const childArgs = [
    "--color=never",
    "--hidden",
    "--no-require-git",
    "--exclude",
    ".git",
    "--exclude",
    "node_modules",
    "--type",
    "f",
    "--max-results",
    String(limit + 1),
  ];
  for (const exclude of blockedRelativeExcludes(root, ctx.blockedPaths)) {
    childArgs.push("--exclude", exclude);
  }
  if (isPathPattern) {
    // fd's --full-path matches absolute paths, so anchor the pattern at root.
    const escapedRoot = root.replace(/[\\*?[\]{}]/g, "\\$&").replace(/\/+$/, "");
    childArgs.push("--full-path", "--glob", "--", `${escapedRoot}/${glob}`);
  } else {
    childArgs.push("--glob", "--", glob);
  }
  childArgs.push(root);

  let result: Awaited<ReturnType<typeof runBinary>>;
  try {
    result = await runBinary("fd", childArgs);
  } catch (error) {
    return errorResult(`Failed to run fd: ${errorMessage(error)}`);
  }
  if (result.signal !== null) {
    return errorResult("Search timed out after 30s; narrow the search root or pattern and try again.");
  }
  if (result.code !== 0) {
    return errorResult(
      `fd exited with code ${result.code}: ${result.stderr.trim() || "unknown error"}`,
      "Check the search root and pattern, then retry."
    );
  }

  const lines = result.stdout
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0 && !isWithinBlocked(line, ctx.blockedPaths))
    .map((line) => path.relative(root, line).split(path.sep).join("/"))
    .slice(0, limit);
  return pageResult("find", lines, `find: ${args.pattern} (under ${root})`, DEFAULT_PAGE_SIZE, {
    deviceId: ctx.deviceId,
    portalId: ctx.portalId,
  });
}

interface RgJsonLine {
  type: string;
  data?: {
    path?: { text?: string };
    line_number?: number;
    lines?: { text?: string };
  };
}

/** Parse rg --json match/context events into "rel:line: text" lines. */
function parseRgEvents(stdout: string, root: string, blockedPaths?: string[]): string[] {
  const lines: string[] = [];
  for (const raw of stdout.split("\n")) {
    if (raw.trim().length === 0) continue;
    let event: RgJsonLine;
    try {
      event = JSON.parse(raw) as RgJsonLine;
    } catch {
      continue;
    }
    if (event.type !== "match" && event.type !== "context") continue;
    const filePath = event.data?.path?.text;
    const lineNumber = event.data?.line_number;
    const text = event.data?.lines?.text;
    if (filePath === undefined || lineNumber === undefined || text === undefined) continue;
    if (isWithinBlocked(filePath, blockedPaths)) continue;
    const relative = path.relative(root, filePath).split(path.sep).join("/");
    const clean = text.replace(/\r?\n?$/, "");
    lines.push(
      event.type === "match"
        ? `${relative}:${lineNumber}: ${clean}`
        : `${relative}-${lineNumber}- ${clean}`
    );
    if (lines.length >= SEARCH_RESULT_LIMIT + 1) break;
  }
  return lines.slice(0, SEARCH_RESULT_LIMIT);
}

/** Start a session-based grep using rg. */
export async function startGrep(
  args: z.infer<typeof grepFilesSchema>,
  ctx: FsToolContext
): Promise<DeviceToolResult> {
  if (!(await binaryExists("rg"))) {
    return errorResult(
      "rg (ripgrep) is required for grep but was not found on PATH.",
      "Install: brew install ripgrep (macOS), apt install ripgrep (Debian/Ubuntu), or see https://github.com/BurntSushi/ripgrep."
    );
  }

  const resolved = resolveRoot(ctx, args.path);
  if (!resolved.ok) return errorResult(resolved.message);
  const { root } = resolved;

  const childArgs = [
    "--no-config",
    "--json",
    "--line-number",
    "--color=never",
    "--hidden",
    "--no-require-git",
    "--glob",
    "!**/.git/**",
    "--glob",
    "!**/node_modules/**",
  ];
  if (args.ignoreCase) childArgs.push("--ignore-case");
  if (args.literal) childArgs.push("--fixed-strings");
  if (args.glob) childArgs.push("--glob", args.glob.replace(/^(!?)(?:\.\/)+/, "$1"));
  for (const exclude of blockedRelativeExcludes(root, ctx.blockedPaths)) {
    childArgs.push("--glob", `!${exclude}`, "--glob", `!${exclude}/**`);
  }
  const context = args.context ?? 3;
  if (context > 0) childArgs.push("--context", String(context));
  childArgs.push("--", args.pattern, root);

  let result: Awaited<ReturnType<typeof runBinary>>;
  try {
    result = await runBinary("rg", childArgs);
  } catch (error) {
    return errorResult(`Failed to run rg: ${errorMessage(error)}`);
  }
  if (result.signal !== null) {
    return errorResult("Search timed out after 30s; narrow the search root or pattern and try again.");
  }
  if (result.code !== 0 && result.code !== 1) {
    return errorResult(
      `rg exited with code ${result.code}: ${result.stderr.trim() || "unknown error"}`,
      "Check the pattern and search root, then retry."
    );
  }

  const lines = parseRgEvents(result.stdout, root, ctx.blockedPaths);
  return pageResult("grep", lines, `grep: ${args.pattern} (under ${root})`, DEFAULT_PAGE_SIZE, {
    deviceId: ctx.deviceId,
    portalId: ctx.portalId,
  });
}

/** Return the next page of a search session, deleting it once exhausted. */
export function getMoreResults(sessionId: string, length?: number): DeviceToolResult {
  const session = sessions.get(sessionId);
  if (!session) {
    return errorResult(
      `Unknown or expired search session: ${sessionId}`,
      "Start a new find/grep search; sessions expire after 10 minutes."
    );
  }
  if (session.expiresAt <= Date.now()) {
    sessions.delete(sessionId);
    return errorResult(
      `Search session has expired: ${sessionId}`,
      "Start a new find/grep search; sessions expire after 10 minutes."
    );
  }
  const size = Math.min(Math.max(1, Math.floor(length ?? DEFAULT_PAGE_SIZE)), MAX_PAGE_SIZE);
  const pageLines = session.lines.slice(session.offset, session.offset + size);
  session.offset += pageLines.length;
  const more = session.lines.length - session.offset;
  let text = renderPage(pageLines.join("\n"));
  if (more > 0) {
    text += `\n\n[${more} more results. Use get_more_results with sessionId=${sessionId} to continue.]`;
  } else {
    sessions.delete(sessionId);
  }
  return textToolResult(`${session.label}\n\n${text}`);
}

/** Cancel a search session and free its buffered results. */
export function stopSearch(sessionId: string): DeviceToolResult {
  if (!sessions.delete(sessionId)) {
    return errorResult(`Unknown or expired search session: ${sessionId}`);
  }
  return textToolResult(`Stopped search session ${sessionId}.`);
}
