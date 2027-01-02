import fs from "node:fs";
import { isUtf8 } from "node:buffer";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createTwoFilesPatch } from "diff";
import { z } from "zod";
import {
  attachFileSchema,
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
  attachFileSchema,
  editFileSchema,
  listDirectorySchema,
  readFileSchema,
  writeFileSchema,
};

// Per-stream capture budgets, mirroring the exec tool. Over-budget content is
// drained and dropped; the result always says what was truncated.
const LIST_ENTRY_LIMIT = 500;
const ATTACH_MAX_BYTES = 5 * 1024 * 1024;
const ATTACH_MAX_TEXT_BYTES = 64 * 1024;

const MIME_BY_EXTENSION: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".avif": "image/avif",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
  ".opus": "audio/opus",
  ".pdf": "application/pdf",
};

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
  /** Device and portal ids, used to tag generated session ids for portal routing. */
  deviceId?: string;
  portalId?: string;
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

function lstatExists(target: string): { exists: boolean; isSymbolicLink: boolean } {
  try {
    const stat = fs.lstatSync(target);
    return { exists: true, isSymbolicLink: stat.isSymbolicLink() };
  } catch {
    return { exists: false, isSymbolicLink: false };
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
  while (!lstatExists(probe).exists) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    missing.unshift(path.basename(probe));
    probe = parent;
  }

  const probeInfo = lstatExists(probe);
  let realBase: string;
  try {
    realBase = fs.realpathSync(probe);
  } catch {
    if (probeInfo.isSymbolicLink) {
      return { ok: false, message: `Refusing to write through a dangling symlink: ${candidate}` };
    }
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
 * Read a text file page by 1-based line offset. Returns line-numbered text
 * with a `next` cursor when more lines remain.
 */
export async function readFile(
  args: z.infer<typeof readFileSchema>,
  ctx: FsToolContext
): Promise<DeviceToolResult> {
  const { path: single, files } = args;
  if (single !== undefined && files === undefined) {
    return readOneFile({ ...args, path: single }, ctx, DEFAULT_MAX_BYTES);
  }
  if (single !== undefined || files === undefined) {
    return errorResult("Pass exactly one of path or files.");
  }

  let remaining = DEFAULT_MAX_BYTES * 2;
  let failed = 0;
  const sections: string[] = [];
  for (const file of files) {
    if (remaining <= 0) {
      sections.push(`==> ${file.path} <==\n[skipped: batch output limit reached; read it separately]`);
      continue;
    }
    const cap = Math.min(DEFAULT_MAX_BYTES, remaining);
    const result = await readOneFile(file, ctx, cap);
    const body = result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    // A line that only misses because earlier files used the budget is not a file error.
    if (result.isError && cap < DEFAULT_MAX_BYTES && body.endsWith("read limit.")) {
      sections.push(`==> ${file.path} <==\n[skipped: batch output limit reached; read it separately]`);
      continue;
    }
    if (result.isError) failed++;
    remaining -= Buffer.byteLength(body, "utf8");
    sections.push(`==> ${file.path} <==\n${body}`);
  }
  return textToolResult(sections.join("\n\n"), failed === files.length);
}

async function readOneFile(
  args: { path: string; offset?: number | undefined; limit?: number | undefined },
  ctx: FsToolContext,
  maxBytes: number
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
  const truncated = truncateHead(selected, { maxLines, maxBytes });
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
      `Line ${startLine} is larger than the ${formatBytes(maxBytes)} read limit.`
    );
  }
  if (truncated.truncated) {
    output += `\n\n${pageNotice(startDisplay, endDisplay, totalLines, truncated)}`;
  } else if (hasMore) {
    output += `\n\n[${totalLines - (startLine + truncated.outputLines - 1)} more lines in file. Use offset=${endDisplay + 1} to continue.]`;
  }

  return textToolResult(output);
}

function sniffAttachmentMime(bytes: Buffer): string | undefined {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 6) {
    const gifHeader = bytes.subarray(0, 6).toString("latin1");
    if (gifHeader === "GIF87a" || gifHeader === "GIF89a") {
      return "image/gif";
    }
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("latin1") === "RIFF" &&
    bytes.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    return "image/webp";
  }
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString("latin1") === "%PDF") {
    return "application/pdf";
  }
  return undefined;
}

function attachmentMime(filePath: string, bytes: Buffer): string | undefined {
  const extension = path.extname(filePath).toLowerCase();
  return sniffAttachmentMime(bytes) ?? MIME_BY_EXTENSION[extension];
}

// Native MCP image blocks work best for raster formats LLM vision APIs accept;
// vector/other image formats go through as embedded resources instead.
const NATIVE_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

/**
 * Retrieve one workspace file as MCP content without copying it manually.
 * This is intentionally explicit and size-capped: images/audio return native
 * content blocks, PDFs/other binaries return an embedded resource blob, and
 * small text files return text. Prefer `read` for text/code; only use this
 * when the user or task actually needs the file itself.
 */
export async function attachFile(
  args: z.infer<typeof attachFileSchema>,
  ctx: FsToolContext
): Promise<DeviceToolResult> {
  const resolved = resolveExisting(ctx, args.path);
  if (!resolved.ok) return errorResult(resolved.message);

  const stat = statExists(resolved.path);
  if (!stat.exists) return errorResult(`Path does not exist: ${resolved.path}`);
  if (stat.isDirectory) {
    return errorResult(`Path is a directory: ${resolved.path}`, "Use ls to list entries, or attach a specific file.");
  }

  const size = fs.statSync(resolved.path).size;
  if (size > ATTACH_MAX_BYTES) {
    return errorResult(
      `File is too large to attach (${formatBytes(size)}; limit ${formatBytes(ATTACH_MAX_BYTES)}).`,
      "Use read with offset/limit for text, or inspect the file locally with exec."
    );
  }

  let bytes: Buffer;
  try {
    bytes = await fs.promises.readFile(resolved.path);
  } catch (error) {
    return errorResult(`Could not read file: ${errorMessage(error)}`);
  }
  if (bytes.length === 0) {
    return textToolResult(`File is empty: ${resolved.path}`);
  }

  const mimeType = attachmentMime(resolved.path, bytes);
  if (mimeType !== undefined && NATIVE_IMAGE_MIMES.has(mimeType)) {
    return {
      content: [
        {
          type: "text",
          text: `Attached ${resolved.path} (${mimeType}, ${formatBytes(bytes.length)}) as an image.`,
        },
        { type: "image", data: bytes.toString("base64"), mimeType },
      ],
    };
  }
  if (mimeType?.startsWith("audio/")) {
    return {
      content: [
        {
          type: "text",
          text: `Attached ${resolved.path} (${mimeType}, ${formatBytes(bytes.length)}) as audio.`,
        },
        { type: "audio", data: bytes.toString("base64"), mimeType },
      ],
    };
  }
  if (mimeType !== undefined) {
    return {
      content: [
        {
          type: "text",
          text: `Attached ${resolved.path} (${mimeType}, ${formatBytes(bytes.length)}) as an embedded resource.`,
        },
        {
          type: "resource",
          resource: {
            uri: pathToFileURL(resolved.path).href,
            mimeType,
            blob: bytes.toString("base64"),
          },
        },
      ],
    };
  }

  if (!bytes.includes(0) && isUtf8(bytes)) {
    if (bytes.length > ATTACH_MAX_TEXT_BYTES) {
      return errorResult(
        `Text file is too large to attach (${formatBytes(bytes.length)}; limit ${formatBytes(ATTACH_MAX_TEXT_BYTES)}).`,
        "Use read with offset/limit to page through it instead."
      );
    }
    return {
      content: [{ type: "text", text: bytes.toString("utf8") }],
    };
  }

  return {
    content: [
      {
        type: "text",
        text: `Attached ${resolved.path} (${formatBytes(bytes.length)}) as a binary embedded resource.`,
      },
      {
        type: "resource",
        resource: {
          uri: pathToFileURL(resolved.path).href,
          mimeType: "application/octet-stream",
          blob: bytes.toString("base64"),
        },
      },
    ],
  };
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
        const flags =
          fs.constants.O_WRONLY |
          fs.constants.O_CREAT |
          fs.constants.O_APPEND |
          (fs.constants.O_NOFOLLOW ?? 0);
        const handle = await fs.promises.open(resolved.path, flags, mode);
        try {
          await handle.writeFile(args.content, "utf8");
        } finally {
          await handle.close();
        }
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
