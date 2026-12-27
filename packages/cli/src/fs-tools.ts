import fs from "node:fs";
import path from "node:path";
import { createTwoFilesPatch } from "diff";
import { z } from "zod";
import {
  editFileSchema,
  listDirectorySchema,
  readFileSchema,
  textToolResult,
  writeFileSchema,
  type DeviceToolResult,
} from "@shellbri/protocol";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, errorResult, formatBytes, pageNotice, truncateHead } from "./truncate.js";

// Re-exported so the daemon can validate args without importing protocol twice.
export {
  editFileSchema,
  listDirectorySchema,
  readFileSchema,
  writeFileSchema,
};

// Per-stream capture budgets, mirroring the exec tool. Over-budget content is
// drained and dropped; the result always says what was truncated.
const LIST_ENTRY_LIMIT = 500;

// Per-path in-process mutex for mutating fs tools. Reads and exec stay unlocked.
const pathLocks = new Map<string, Promise<void>>();

async function withPathLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = pathLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  pathLocks.set(key, tail);
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (pathLocks.get(key) === tail) pathLocks.delete(key);
  }
}

export interface FsToolContext {
  workspaceRoots: string[];
  /** Directories blocked by local policy (config dir, credential dirs). */
  blockedPaths?: string[];
  /** Regex patterns blocked for exec/start_process. */
  blockedCommands?: string[];
  /** Called with the unified diff produced by write/edit for live inspection. */
  onDiff?: (diff: string) => void;
}

function statExists(target: string): { exists: boolean; isDirectory: boolean } {
  try {
    const stat = fs.statSync(target);
    return { exists: true, isDirectory: stat.isDirectory() };
  } catch {
    return { exists: false, isDirectory: false };
  }
}

function withinRoot(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Resolves an existing workspace-relative path and checks it stays inside the
 * roots. Sensitive paths (the daemon's own credential file) are blocked even
 * when they happen to live inside a workspace.
 */
function resolveExisting(
  ctx: FsToolContext,
  input: string | undefined
): { ok: true; path: string } | { ok: false; message: string } {
  if (input === undefined) {
    return { ok: false, message: "A path argument is required." };
  }
  const roots = ctx.workspaceRoots;
  const primary = roots[0]!;
  const candidate = path.resolve(primary, input);
  let real: string;
  try {
    real = fs.realpathSync(candidate);
  } catch {
    return { ok: false, message: `Path does not exist: ${candidate}` };
  }

  const inside = roots.some((root) => withinRoot(root, real));
  if (!inside) {
    return {
      ok: false,
      message: `Path is outside the workspace roots (${roots.join(", ")}): ${real}`,
    };
  }

  if ((ctx.blockedPaths ?? []).some((blocked) => withinRoot(blocked, real))) {
    return { ok: false, message: `Path is blocked by local policy: ${real}` };
  }

  const basename = path.basename(real).toLowerCase();
  if (basename === "device.json") {
    return { ok: false, message: `Refusing to touch the daemon credential file: ${real}` };
  }

  return { ok: true, path: real };
}

/**
 * Resolves a workspace-relative path that may not exist yet (for write/edit).
 * The deepest existing ancestor is real-pathed (so symlink escapes are caught);
 * the missing tail is appended inside the real root.
 */
function resolveWritable(
  ctx: FsToolContext,
  input: string | undefined
): { ok: true; path: string } | { ok: false; message: string } {
  if (input === undefined) {
    return { ok: false, message: "A path argument is required." };
  }
  const roots = ctx.workspaceRoots;
  const primary = roots[0]!;
  const candidate = path.resolve(primary, input);

  const missing: string[] = [];
  let probe = candidate;
  while (!statExists(probe).exists) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    missing.unshift(path.basename(probe));
    probe = parent;
  }

  let realBase: string;
  try {
    realBase = fs.realpathSync(probe);
  } catch {
    return { ok: false, message: `Path does not exist: ${candidate}` };
  }
  const inside = roots.some((root) => withinRoot(root, realBase));
  if (!inside) {
    return {
      ok: false,
      message: `Path is outside the workspace roots (${roots.join(", ")}): ${candidate}`,
    };
  }
  if ((ctx.blockedPaths ?? []).some((blocked) => withinRoot(blocked, realBase))) {
    return { ok: false, message: `Path is blocked by local policy: ${candidate}` };
  }

  const real = path.join(realBase, ...missing);
  const basename = path.basename(real).toLowerCase();
  if (basename === "device.json") {
    return { ok: false, message: `Refusing to touch the daemon credential file: ${real}` };
  }

  return { ok: true, path: real };
}


/**
 * Read a text file page by 1-based line offset. Returns line-numbered text
 * with a `next` cursor when more lines remain.
 */
export async function readFile(
  args: z.infer<typeof readFileSchema>,
  ctx: FsToolContext
): Promise<DeviceToolResult> {
  const resolved = resolveExisting(ctx, args.path);
  if (!resolved.ok) return errorResult(resolved.message);

  const stat = statExists(resolved.path);
  if (!stat.exists) return errorResult(`Path does not exist: ${resolved.path}`);
  if (stat.isDirectory) {
    return errorResult(`Path is a directory: ${resolved.path}`, "Use the ls tool to list directory entries.");
  }
  const size = fs.statSync(resolved.path).size;
  if (size > 20 * 1024 * 1024) {
    return errorResult(
      `File is too large to read directly (${formatBytes(size)}).`,
      "Use exec with head/sed to inspect part of it."
    );
  }

  const startLine = args.offset === undefined ? 1 : Math.max(1, Math.floor(args.offset));
  const maxLines = Math.min(Math.max(1, Math.floor(args.limit ?? DEFAULT_MAX_LINES)), 10_000);

  let content: string;
  try {
    content = await fs.promises.readFile(resolved.path, "utf8");
  } catch (error) {
    return errorResult(`Could not read file: ${errorMessage(error)}`);
  }
  if (content.length === 0) {
    return textToolResult(`${resolved.path} (empty file)`);
  }
  if (content.includes("\0")) {
    return errorResult(`Cannot read binary file: ${resolved.path}`, "Use exec for binary inspection if needed.");
  }

  const lines = content.split("\n");
  const totalLines = lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
  if (startLine > totalLines) {
    return errorResult(
      `Offset ${startLine} is beyond the end of ${resolved.path} (${totalLines} lines).`
    );
  }

  const selected = lines.slice(startLine - 1, startLine - 1 + maxLines).join("\n");
  const truncated = truncateHead(selected, { maxLines, maxBytes: DEFAULT_MAX_BYTES });
  const startDisplay = startLine;
  const endDisplay = startLine + truncated.outputLines - 1;
  const hasMore = startLine + truncated.outputLines <= totalLines;

  const numbered = truncated.content
    .split("\n")
    .map((line, index) => `${String(startDisplay + index).padStart(String(endDisplay).length)}: ${line}`)
    .join("\n");

  let output = numbered;
  if (truncated.firstLineExceedsLimit) {
    return errorResult(
      `Line ${startLine} is larger than the ${formatBytes(DEFAULT_MAX_BYTES)} read limit.`
    );
  }
  if (truncated.truncated) {
    output += `\n\n${pageNotice(startDisplay, endDisplay, totalLines, truncated)}`;
  } else if (hasMore) {
    output += `\n\n[${totalLines - (startLine + truncated.outputLines - 1)} more lines in file. Use offset=${endDisplay + 1} to continue.]`;
  }

  return textToolResult(output);
}

/** Create parent directories, then write or append to a file. */
export async function writeFile(
  args: z.infer<typeof writeFileSchema>,
  ctx: FsToolContext
): Promise<DeviceToolResult> {
  const resolved = resolveWritable(ctx, args.path);
  if (!resolved.ok) return errorResult(resolved.message);

  return withPathLock(resolved.path, async () => {
    const existing = statExists(resolved.path);
    if (existing.exists && existing.isDirectory) {
      return errorResult(`Path is a directory: ${resolved.path}`);
    }

    let previousContent: string | null = null;
    if (ctx.onDiff) {
      if (existing.exists) {
        try {
          const stat = fs.statSync(resolved.path);
          previousContent =
            stat.size <= 4 * 1024 * 1024
              ? await fs.promises.readFile(resolved.path, "utf8")
              : null;
        } catch {
          previousContent = null;
        }
      } else {
        previousContent = "";
      }
    }

    try {
      await fs.promises.mkdir(path.dirname(resolved.path), { recursive: true });
    } catch (error) {
      return errorResult(`Could not create parent directories: ${errorMessage(error)}`);
    }

    const mode = existing.exists ? fs.statSync(resolved.path).mode & 0o777 : 0o644;
    const bytes = Buffer.byteLength(args.content, "utf8");

    if (args.append) {
      try {
        await fs.promises.appendFile(resolved.path, args.content, { mode });
      } catch (error) {
        return errorResult(`Could not append to file: ${errorMessage(error)}`);
      }
      if (ctx.onDiff && previousContent !== null) {
        ctx.onDiff(
          createTwoFilesPatch(
            resolved.path,
            resolved.path,
            previousContent,
            previousContent + args.content,
            "",
            "",
            { context: 3 }
          )
        );
      }
      return textToolResult(`Appended ${bytes} bytes to ${resolved.path}.`);
    }

    const temp = `${resolved.path}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    try {
      await fs.promises.writeFile(temp, args.content, { mode });
      await fs.promises.rename(temp, resolved.path);
    } catch (error) {
      await fs.promises.rm(temp, { force: true }).catch(() => {});
      return errorResult(`Could not write file: ${errorMessage(error)}`);
    }

    if (ctx.onDiff && previousContent !== null) {
      ctx.onDiff(
        createTwoFilesPatch(
          resolved.path,
          resolved.path,
          previousContent,
          args.content,
          "",
          "",
          { context: 3 }
        )
      );
    }

    return textToolResult(`Wrote ${resolved.path} (${bytes} bytes).`);
  });
}

function firstChangedLine(before: string, after: string): number {
  const a = before.split("\n");
  const b = after.split("\n");
  let index = 0;
  while (index < a.length && index < b.length && a[index] === b[index]) index++;
  return index + 1;
}

/**
 * Apply one or more exact oldText/newText replacements against the original
 * file. Each oldText must match exactly once and edits must not overlap.
 * Returns a unified diff and preserves BOM, CRLF line endings, and file mode.
 */
export async function editFile(
  args: z.infer<typeof editFileSchema>,
  ctx: FsToolContext
): Promise<DeviceToolResult> {
  const resolved = resolveExisting(ctx, args.path);
  if (!resolved.ok) return errorResult(resolved.message);
  if (args.edits.length === 0) {
    return errorResult("edits must contain at least one replacement.");
  }

  return withPathLock(resolved.path, async () => {
    let raw: string;
    try {
      raw = await fs.promises.readFile(resolved.path, "utf8");
    } catch (error) {
      return errorResult(`Could not read file: ${errorMessage(error)}`);
    }

    const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
    const text = bom ? raw.slice(1) : raw;
    const usesCrlf = text.includes("\r\n");
    const normalized = usesCrlf ? text.replace(/\r\n/g, "\n") : text;

    const matches: Array<{ start: number; end: number; newText: string; index: number }> = [];
    for (let index = 0; index < args.edits.length; index++) {
      const edit = args.edits[index]!;
      if (edit.oldText.length === 0) {
        return errorResult(`edits[${index}].oldText must not be empty.`);
      }
      if (edit.oldText === edit.newText) {
        return errorResult(`edits[${index}] has identical oldText and newText; nothing to do.`);
      }
      const first = normalized.indexOf(edit.oldText);
      if (first === -1) {
        return errorResult(
          `edits[${index}].oldText was not found in ${resolved.path}. The file may have changed since it was read; read it again and retry.`
        );
      }
      const second = normalized.indexOf(edit.oldText, first + 1);
      if (second !== -1) {
        return errorResult(
          `edits[${index}].oldText occurs more than once in ${resolved.path}. Include more surrounding context so it matches exactly one place.`
        );
      }
      matches.push({ start: first, end: first + edit.oldText.length, newText: edit.newText, index });
    }

    const sorted = [...matches].sort((a, b) => a.start - b.start);
    for (let index = 1; index < sorted.length; index++) {
      const previous = sorted[index - 1]!;
      const current = sorted[index]!;
      if (current.start < previous.end) {
        return errorResult(
          `edits[${previous.index}] and edits[${current.index}] overlap in ${resolved.path}. Merge nearby changes into one edit.`
        );
      }
    }

    let updated = normalized;
    for (const match of [...sorted].reverse()) {
      updated = updated.slice(0, match.start) + match.newText + updated.slice(match.end);
    }
    const finalRaw = bom + (usesCrlf ? updated.replace(/\n/g, "\r\n") : updated);

    const mode = fs.statSync(resolved.path).mode & 0o777;
    const temp = `${resolved.path}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    try {
      await fs.promises.writeFile(temp, finalRaw, { mode });
      await fs.promises.rename(temp, resolved.path);
    } catch (error) {
      await fs.promises.rm(temp, { force: true }).catch(() => {});
      return errorResult(`Could not write file: ${errorMessage(error)}`);
    }

    const diff = createTwoFilesPatch(resolved.path, resolved.path, normalized, updated, "", "", {
      context: 3,
    });
    ctx.onDiff?.(diff);
    const truncated = truncateHead(diff, { maxBytes: DEFAULT_MAX_BYTES });
    const body = truncated.firstLineExceedsLimit
      ? diff.slice(0, DEFAULT_MAX_BYTES)
      : truncated.content;
    const note =
      truncated.truncated || truncated.firstLineExceedsLimit
        ? `\n\n[diff truncated; ${diff.length} chars total]`
        : "";
    const line = firstChangedLine(normalized, updated);

    return {
      content: [
        {
          type: "text",
          text: `Applied ${args.edits.length} edit(s) to ${resolved.path} (first change at line ${line}).\n\n${body}${note}`,
        },
      ],
      structuredContent: { edits: args.edits.length, firstChangedLine: line },
    };
  });
}

const HIDDEN_ENTRY = /^\./;

function entryType(name: string, stat: fs.Dirent): string {
  if (stat.isDirectory()) return `${name}/`;
  if (stat.isSymbolicLink()) return `${name}@`;
  return name;
}

/** List a directory, non-recursive and sorted, with dotfiles included. */
export async function listDirectory(
  args: z.infer<typeof listDirectorySchema>,
  ctx: FsToolContext
): Promise<DeviceToolResult> {
  const resolved = resolveExisting(ctx, args.path);
  if (!resolved.ok) return textToolResult(resolved.message, true);

  const stat = statExists(resolved.path);
  if (!stat.exists) return textToolResult(`Path does not exist: ${resolved.path}`, true);
  if (!stat.isDirectory) {
    return textToolResult(`Path is not a directory: ${resolved.path}`, true);
  }

  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(resolved.path, { withFileTypes: true });
  } catch (error) {
    return textToolResult(`Could not read directory: ${errorMessage(error)}`, true);
  }

  const sorted = entries.sort((a, b) => a.name.localeCompare(b.name));
  const hidden = sorted.filter((entry) => HIDDEN_ENTRY.test(entry.name));
  const visible = sorted.filter((entry) => !HIDDEN_ENTRY.test(entry.name));
  const ordered = [...hidden, ...visible];
  const shown = ordered.slice(0, LIST_ENTRY_LIMIT).map((entry) => entryType(entry.name, entry));
  const total = ordered.length;
  const note =
    total > LIST_ENTRY_LIMIT
      ? `\n\n[truncated: showing ${LIST_ENTRY_LIMIT} of ${total} entries]`
      : "";

  return textToolResult(
    `${resolved.path} (${total} entries)\n${shown.join("\n")}${note}`,
    false
  );
}

/**
 * Walk the workspace and match paths against a glob or substring pattern.
 * The workspace root is searched; an explicit searchRoot is resolved like a
 * target path (so it cannot escape the workspace).
 */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
