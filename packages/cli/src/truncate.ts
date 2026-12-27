import { textToolResult, type DeviceToolResult } from "@shellbri/protocol";

// One truncation contract for every tool: two independent limits, whichever
// is hit first, and never a partial line. Mirrors the Pi tool contract.
export const DEFAULT_MAX_LINES = 2_000;
export const DEFAULT_MAX_BYTES = 50 * 1024;
export const DEFAULT_PAGE_LINES = 100;

export type TruncatedBy = "lines" | "bytes" | null;

export interface Truncation {
  content: string;
  truncated: boolean;
  truncatedBy: TruncatedBy;
  totalLines: number;
  totalBytes: number;
  outputLines: number;
  outputBytes: number;
  firstLineExceedsLimit: boolean;
  maxLines: number;
  maxBytes: number;
}

function splitLines(content: string): string[] {
  if (content.length === 0) return [];
  const lines = content.split("\n");
  if (content.endsWith("\n")) lines.pop();
  return lines;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/** Keep the first complete lines that fit within both caps. */
export function truncateHead(
  content: string,
  options: { maxLines?: number; maxBytes?: number } = {}
): Truncation {
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const lines = splitLines(content);
  const totalLines = lines.length;
  const totalBytes = Buffer.byteLength(content, "utf8");

  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return {
      content,
      truncated: false,
      truncatedBy: null,
      totalLines,
      totalBytes,
      outputLines: totalLines,
      outputBytes: totalBytes,
      firstLineExceedsLimit: false,
      maxLines,
      maxBytes,
    };
  }

  const firstLineBytes = Buffer.byteLength(lines[0] ?? "", "utf8");
  if (firstLineBytes > maxBytes) {
    return {
      content: "",
      truncated: true,
      truncatedBy: "bytes",
      totalLines,
      totalBytes,
      outputLines: 0,
      outputBytes: 0,
      firstLineExceedsLimit: true,
      maxLines,
      maxBytes,
    };
  }

  const kept: string[] = [];
  let bytes = 0;
  let truncatedBy: TruncatedBy = "lines";
  for (let index = 0; index < lines.length && index < maxLines; index++) {
    const lineBytes = Buffer.byteLength(lines[index]!, "utf8") + (index > 0 ? 1 : 0);
    if (bytes + lineBytes > maxBytes) {
      truncatedBy = "bytes";
      break;
    }
    kept.push(lines[index]!);
    bytes += lineBytes;
  }
  if (kept.length >= maxLines && bytes <= maxBytes) truncatedBy = "lines";

  return {
    content: kept.join("\n"),
    truncated: true,
    truncatedBy,
    totalLines,
    totalBytes,
    outputLines: kept.length,
    outputBytes: Buffer.byteLength(kept.join("\n"), "utf8"),
    firstLineExceedsLimit: false,
    maxLines,
    maxBytes,
  };
}

function sliceTailByBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  let start = bytes.length - maxBytes;
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString("utf8");
}

/** Keep the last complete lines that fit within both caps. */
export function truncateTail(
  content: string,
  options: { maxLines?: number; maxBytes?: number } = {}
): Truncation {
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const lines = splitLines(content);
  const totalLines = lines.length;
  const totalBytes = Buffer.byteLength(content, "utf8");

  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return {
      content,
      truncated: false,
      truncatedBy: null,
      totalLines,
      totalBytes,
      outputLines: totalLines,
      outputBytes: totalBytes,
      firstLineExceedsLimit: false,
      maxLines,
      maxBytes,
    };
  }

  const lastLine = lines[lines.length - 1] ?? "";
  if (Buffer.byteLength(lastLine, "utf8") > maxBytes) {
    const kept = sliceTailByBytes(lastLine, maxBytes);
    return {
      content: kept,
      truncated: true,
      truncatedBy: "bytes",
      totalLines,
      totalBytes,
      outputLines: kept.length > 0 ? 1 : 0,
      outputBytes: Buffer.byteLength(kept, "utf8"),
      firstLineExceedsLimit: true,
      maxLines,
      maxBytes,
    };
  }

  const kept: string[] = [];
  let bytes = 0;
  let truncatedBy: TruncatedBy = "lines";
  let index = lines.length - 1;
  for (; index >= 0 && kept.length < maxLines; index--) {
    const line = lines[index]!;
    const lineBytes = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
    if (bytes + lineBytes > maxBytes) {
      truncatedBy = "bytes";
      break;
    }
    kept.unshift(line);
    bytes += lineBytes;
  }
  if (index >= 0 && truncatedBy !== "bytes") truncatedBy = "lines";

  const keptContent = kept.join("\n");
  return {
    content: keptContent,
    truncated: true,
    truncatedBy,
    totalLines,
    totalBytes,
    outputLines: kept.length,
    outputBytes: Buffer.byteLength(keptContent, "utf8"),
    firstLineExceedsLimit: false,
    maxLines,
    maxBytes,
  };
}

/** Truncates a single line to a short display budget, for grep-style output. */
export function truncateLine(line: string, maxChars = 500): { text: string; wasTruncated: boolean } {
  if (line.length <= maxChars) return { text: line, wasTruncated: false };
  return { text: `${line.slice(0, maxChars)}... [truncated]`, wasTruncated: true };
}

/** Adds a standard continuation notice to an already-truncated page. */
export function pageNotice(
  startLine: number,
  endLine: number,
  totalLines: number,
  truncated: Truncation
): string {
  const limit =
    truncated.truncatedBy === "bytes"
      ? ` (${formatBytes(truncated.maxBytes)} limit)`
      : "";
  return `[Showing lines ${startLine}-${endLine} of ${totalLines}${limit}. Use offset=${endLine + 1} to continue.]`;
}

/** Builds an error result whose text tells the model what to do next. */
export function errorResult(message: string, hint?: string): DeviceToolResult {
  return textToolResult(hint ? `${message}\n\n${hint}` : message, true);
}
