import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  replaceControlCharacters,
  stripTerminalSequences,
} from "@earendil-works/pi-tui";
import type { AuditCallEntry } from "./tui.js";

const SPOOL_THRESHOLD_BYTES = 16 * 1024;
const SPOOL_PREVIEW_CHARS = 8 * 1024;

export interface SpoolFile {
  path: string;
  lineCount: number;
}

function sanitizeCallId(callId: string): string {
  const cleaned = callId.replace(/[^A-Za-z0-9._-]/g, "_");
  return cleaned.length > 0 ? cleaned : "call";
}

function sanitizeLine(text: string): string {
  const withTabs = text.replace(/\t/g, "  ");
  return replaceControlCharacters(stripTerminalSequences(withTabs)).replace(/\s+$/, "");
}

function sanitizeSnapshotText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) =>
      stripTerminalSequences(line)
        // Strip non-printable C0/DEL control bytes while preserving tabs.
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
        .replace(/[ \t]+$/, "")
    )
    .join("\n");
}

function fencedBlock(content: string, lang = ""): string {
  let longest = 0;
  for (const match of content.matchAll(/`+/g)) {
    if (match[0].length > longest) longest = match[0].length;
  }
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${lang}\n${content}\n${fence}`;
}

function countTextLines(text: string): number {
  const lines = text.replace(/\r\n?/g, "\n").split("\n").map(sanitizeLine);
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.length;
}

function previewText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const cut = text.lastIndexOf("\n", maxChars);
  return text.slice(0, cut > 0 ? cut : maxChars);
}

export function previewTailText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let tail = text.slice(text.length - maxChars);
  const firstNewline = tail.indexOf("\n");
  if (firstNewline >= 0 && firstNewline < tail.length - 1) {
    tail = tail.slice(firstNewline + 1);
  }
  return tail;
}

function isCommandTool(tool: string): boolean {
  return tool === "exec" || tool === "start_process";
}

function prettyArgs(args: Record<string, unknown>): string {
  try {
    return JSON.stringify(args, null, 2) ?? "{}";
  } catch {
    return "{}";
  }
}

export function formatDuration(ms: number): string {
  const value = Math.max(0, ms);
  if (value < 1_000) return `${Math.round(value)}ms`;
  if (value < 60_000) return `${(value / 1_000).toFixed(1)}s`;
  return `${Math.floor(value / 60_000)}m${Math.round((value % 60_000) / 1_000)}s`;
}

function writePrivateFile(filePath: string, content: string): void {
  fs.writeFileSync(filePath, content, { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Best effort on platforms without POSIX modes.
  }
}

/** Owns the per-run temp directory used for spooled output, diffs, and editor snapshots. */
export class TuiSpool {
  private dir: string | null = null;
  private dirUsed = false;
  private readonly exitCleanup = (): void => {
    this.cleanup();
  };

  private ensureDir(): string {
    if (this.dir !== null) return this.dir;
    const dir = path.join(os.tmpdir(), `shellbri-tui-${process.pid}`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Best effort on platforms without POSIX modes.
    }
    this.dir = dir;
    this.dirUsed = true;
    process.once("exit", this.exitCleanup);
    return dir;
  }

  writeContent(callId: string, field: "diff" | "output", content: string): SpoolFile {
    const dir = this.ensureDir();
    const extension = field === "diff" ? "diff" : "txt";
    const filePath = path.join(dir, `call-${sanitizeCallId(callId)}.${extension}`);
    writePrivateFile(filePath, content);
    this.dirUsed = true;
    return { path: filePath, lineCount: countTextLines(content) };
  }

  /** Write a snapshot for ctrl+g; the caller removes the file after the editor exits. */
  writeSnapshot(callId: string, content: string): string {
    const dir = this.ensureDir();
    const filePath = path.join(dir, `call-${sanitizeCallId(callId)}.md`);
    writePrivateFile(filePath, content);
    this.dirUsed = true;
    return filePath;
  }

  cleanup(): void {
    process.off("exit", this.exitCleanup);
    if (this.dir === null) return;
    const dir = this.dir;
    this.dir = null;
    if (!this.dirUsed) return;
    this.dirUsed = false;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Cleanup is best effort.
    }
  }
}

/** Spool large diff/output payloads and keep a bounded preview on the entry. */
export function maybeSpoolEntry(entry: AuditCallEntry, spool: TuiSpool): void {
  const fullDiff = entry.diff;
  const fullOutput = entry.output;
  const diffBytes = fullDiff !== undefined ? Buffer.byteLength(fullDiff, "utf8") : 0;
  const outputBytes = fullOutput !== undefined ? Buffer.byteLength(fullOutput, "utf8") : 0;
  const spoolDiff = diffBytes > SPOOL_THRESHOLD_BYTES;
  const spoolOutput = outputBytes > SPOOL_THRESHOLD_BYTES;
  if (!spoolDiff && !spoolOutput) return;

  let diffSpool: SpoolFile | undefined;
  let outputSpool: SpoolFile | undefined;
  try {
    if (spoolDiff && fullDiff !== undefined) {
      diffSpool = spool.writeContent(entry.callId, "diff", fullDiff);
    }
    if (spoolOutput && fullOutput !== undefined) {
      outputSpool = spool.writeContent(entry.callId, "output", fullOutput);
    }
  } catch {
    return;
  }

  if (diffSpool !== undefined && fullDiff !== undefined) {
    entry.diffSpool = diffSpool;
    entry.diff = previewText(fullDiff, SPOOL_PREVIEW_CHARS);
  }
  if (outputSpool !== undefined && fullOutput !== undefined) {
    entry.outputSpool = outputSpool;
    entry.output = isCommandTool(entry.tool)
      ? previewTailText(fullOutput, SPOOL_PREVIEW_CHARS)
      : previewText(fullOutput, SPOOL_PREVIEW_CHARS);
  }
}

/** Build the readable snapshot opened by ctrl+g in $EDITOR. */
export function formatCallSnapshot(
  entry: AuditCallEntry,
  fullSpoolContent?: string
): string {
  const readSpool = (filePath: string | undefined): string | undefined => {
    if (filePath === undefined) return undefined;
    try {
      return fs.readFileSync(filePath, "utf8");
    } catch {
      return undefined;
    }
  };

  let diff = entry.diff;
  let output = entry.output;
  if (fullSpoolContent !== undefined) {
    if (entry.diffSpool !== undefined && entry.outputSpool === undefined) {
      diff = fullSpoolContent;
    } else if (entry.outputSpool !== undefined && entry.diffSpool === undefined) {
      output = fullSpoolContent;
    } else if (entry.diffSpool === undefined && entry.outputSpool === undefined) {
      if (entry.output !== undefined || entry.diff === undefined) output = fullSpoolContent;
      else diff = fullSpoolContent;
    } else {
      // Both fields were spooled; diff was historically the primary field.
      diff = fullSpoolContent;
    }
  } else {
    const fullDiff = readSpool(entry.diffSpool?.path);
    if (fullDiff !== undefined) diff = fullDiff;
    const fullOutput = readSpool(entry.outputSpool?.path);
    if (fullOutput !== undefined) output = fullOutput;
  }

  const lines = [
    `tool: ${entry.tool}`,
    `status: ${entry.status}`,
    `timestamp: ${new Date(entry.startedAt).toISOString()}`,
    `duration: ${formatDuration(entry.durationMs ?? 0)}`,
    `callId: ${entry.callId}`,
  ];

  const remainingArgs: Record<string, unknown> = {};
  const blockArgs: Array<{ key: string; value: string; lang: string }> = [];
  for (const [key, value] of Object.entries(entry.args)) {
    const isCmd = isCommandTool(entry.tool) && key === "command";
    if (typeof value === "string" && (value.includes("\n") || (isCmd && value.includes('"')))) {
      blockArgs.push({ key, value: sanitizeSnapshotText(value), lang: isCmd ? "sh" : "" });
    } else {
      remainingArgs[key] = value;
    }
  }

  for (const block of blockArgs) {
    lines.push("", `${block.key}:`, fencedBlock(block.value, block.lang));
  }
  if (Object.keys(remainingArgs).length > 0 || blockArgs.length === 0) {
    lines.push("", "args:", prettyArgs(remainingArgs));
  }
  if (diff !== undefined && diff.length > 0) {
    lines.push("", "diff:", sanitizeSnapshotText(diff));
  }
  if (output !== undefined && output.length > 0) {
    lines.push("", "output:", sanitizeSnapshotText(output));
  }
  return `${lines.join("\n")}\n`;
}

export function resolveEditorCommand(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.VISUAL?.trim() || env.EDITOR?.trim();
  if (configured !== undefined && configured.length > 0) return configured;
  return process.platform === "win32" ? "notepad" : "vi";
}
