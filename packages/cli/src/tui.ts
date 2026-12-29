import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CURSOR_MARKER,
  ProcessTerminal,
  TuiAltScreen,
  matchesKey,
  renderFakeCursor,
  replaceControlCharacters,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type {
  DaemonEventBus,
  DaemonPausedEvent,
  ToolEndEvent,
  ToolOutputEvent,
  ToolStartEvent,
  ToolStatus,
  WsStatus,
  WsStatusEvent,
} from "./events.js";
import {
  TuiSpool,
  formatCallSnapshot,
  formatDuration,
  maybeSpoolEntry,
  resolveEditorCommand,
} from "./tui-spool.js";
import { READ_ONLY_BLOCKED_TOOLS } from "./policy.js";

export { formatCallSnapshot, formatDuration, resolveEditorCommand };

const MIN_ROWS = 6;
const MAX_ENTRIES = 1_000;
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const SPINNER_INTERVAL_MS = 100;
const COMMAND_PREVIEW_LINES = 2;
const DIFF_PREVIEW_LINES = 6;
const EXPAND_MAX_OUTPUT_LINES = 30;
const EXPAND_ALL_CARD_MAX_LINES = 5;
const EXPAND_ALL_SELECTED_MAX_LINES = 9;
const EXPANDED_ARG_KEYS = ["pattern", "glob", "cwd", "offset", "limit"] as const;
const CARD_PAD_X = 2;

// Muted RGB card backgrounds inspired by pi's dark.json theme:
// toolPendingBg (slate), toolSuccessBg (teal-green), toolErrorBg (rust-red), selectedBg (indigo-blue).
const STATUS_BG_RGB: Record<CallRowStatus, readonly [number, number, number]> = {
  running: [42, 44, 51],
  ok: [36, 52, 46],
  error: [58, 39, 36],
  blocked: [58, 50, 32],
};
const SELECTED_BG_RGB: readonly [number, number, number] = [42, 48, 72];

export type CallRowStatus = "running" | ToolStatus;

export interface AuditCallEntry {
  callId: string;
  tool: string;
  summary: string;
  args: Record<string, unknown>;
  startedAt: number;
  status: CallRowStatus;
  endedAt?: number;
  durationMs?: number;
  resultPreview?: string;
  diff?: string;
  output?: string;
  diffSpool?: { path: string; lineCount: number };
  outputSpool?: { path: string; lineCount: number };
  exitCode?: number | undefined;
  exitLabel?: string | undefined;
  liveOutput?: string | undefined;
  liveTotalLines?: number | undefined;
}

export interface RenderOptions {
  rows?: number;
  color?: boolean;
  now?: number;
}

function styleSgr(text: string, open: string, close: string, color: boolean): string {
  if (!color || text.length === 0) return text;
  return `\x1b[${open}m${text}\x1b[${close}m`;
}

function styleFg(text: string, code: number, color: boolean): string {
  return styleSgr(text, String(code), "39", color);
}

function styleDim(text: string, color: boolean): string {
  return styleSgr(text, "2", "22", color);
}

function styleBold(text: string, color: boolean): string {
  return styleSgr(text, "1", "22", color);
}

function styleBgRgb(
  text: string,
  rgb: readonly [number, number, number],
  color: boolean
): string {
  if (!color || text.length === 0) return text;
  const bg = `\x1b[48;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;
  // Truncation helpers may emit a full reset; re-apply the card tint after it.
  const body = text.includes("\x1b[0m")
    ? text.split("\x1b[0m").join(`\x1b[0m${bg}`)
    : text;
  return `${bg}${body}\x1b[49m`;
}

function selectGutter(color: boolean): string {
  return styleFg("▎", 36, color);
}

function fitLine(line: string, width: number): string {
  return truncateToWidth(line, width, "…", true);
}

function padToWidth(text: string, width: number): string {
  const current = visibleWidth(text);
  if (current >= width) return text;
  return text + " ".repeat(width - current);
}

/** Pin a badge to the right edge, reserving its width before truncating the left side. */
function pinRight(left: string, right: string, width: number): string {
  const rightWidth = visibleWidth(right);
  if (rightWidth >= width) return fitLine(right, width);
  const maxLeft = Math.max(0, width - rightWidth - 1);
  const leftFitted = left.length === 0 ? "" : truncateToWidth(left, maxLeft, "…", false);
  const gap = Math.max(1, width - visibleWidth(leftFitted) - rightWidth);
  const combined = `${leftFitted}${" ".repeat(gap)}${right}`;
  return visibleWidth(combined) <= width ? combined : fitLine(combined, width);
}

interface FooterHint {
  wideKey: string;
  compactKey: string;
  label: string;
  priority: number;
}

const MAIN_FOOTER_HINTS: readonly FooterHint[] = [
  { wideKey: "[jk]", compactKey: "jk", label: "nav", priority: 90 },
  { wideKey: "[enter]", compactKey: "⏎", label: "expand", priority: 70 },
  { wideKey: "[ctrl+o]", compactKey: "^o", label: "all", priority: 30 },
  { wideKey: "[ctrl+g]", compactKey: "^g", label: "edit", priority: 60 },
  { wideKey: "[/]", compactKey: "/", label: "filter", priority: 80 },
  { wideKey: "[p]", compactKey: "p", label: "pause", priority: 40 },
  { wideKey: "[x]", compactKey: "x", label: "kill", priority: 50 },
  { wideKey: "[q]", compactKey: "q", label: "quit", priority: 100 },
];

const PAGER_FOOTER_HINTS: readonly FooterHint[] = [
  { wideKey: "[j/k]", compactKey: "jk", label: "scroll", priority: 90 },
  { wideKey: "[ctrl+d/u]", compactKey: "^d/^u", label: "page", priority: 50 },
  { wideKey: "[ctrl+g]", compactKey: "^g", label: "edit", priority: 60 },
  { wideKey: "[esc/z]", compactKey: "esc", label: "back", priority: 100 },
];

const FOOTER_WIDE_MIN_WIDTH = 105;

function joinHintParts(
  parts: ReadonlyArray<{ key: string; label: string; order: number }>,
  separator: string,
  color: boolean
): string {
  return parts
    .map((part) => `${styleFg(part.key, 36, color)}${styleDim(` ${part.label}`, color)}`)
    .join(styleDim(separator, color));
}

function hintPlainWidth(
  parts: ReadonlyArray<{ key: string; label: string; order: number }>,
  separator: string
): number {
  if (parts.length === 0) return 0;
  const body = parts.reduce((sum, part) => sum + part.key.length + 1 + part.label.length, 0);
  return body + separator.length * (parts.length - 1);
}

function footerHintLine(
  hints: readonly FooterHint[],
  width: number,
  color: boolean
): string {
  if (width >= FOOTER_WIDE_MIN_WIDTH) {
    return joinHintParts(
      hints.map((hint, order) => ({ key: hint.wideKey, label: hint.label, order })),
      "  ",
      color
    );
  }

  const compact = hints.map((hint, order) => ({
    key: hint.compactKey,
    label: hint.label,
    priority: hint.priority,
    order,
  }));
  if (hintPlainWidth(compact, " · ") <= width) {
    return joinHintParts(compact, " · ", color);
  }
  if (hintPlainWidth(compact, "  ") <= width) {
    return joinHintParts(compact, "  ", color);
  }

  // Ultra-narrow: drop lowest-priority whole hints rather than truncating a token.
  const selected: typeof compact = [];
  const byPriority = [...compact].sort(
    (left, right) => right.priority - left.priority || left.order - right.order
  );
  for (const item of byPriority) {
    const candidate = [...selected, item].sort((left, right) => left.order - right.order);
    if (hintPlainWidth(candidate, " · ") <= width) selected.push(item);
  }
  const ordered = selected.sort((left, right) => left.order - right.order);
  if (ordered.length === 0) return "";
  return joinHintParts(ordered, " · ", color);
}

function cardPadX(width: number): number {
  if (width <= 1) return 0;
  const preferred = width < 90 ? 1 : CARD_PAD_X;
  return width - 1 > preferred * 2 + 4 ? preferred : 0;
}

export function statusColorCode(status: string): number {
  if (status === "online") return 32;
  if (status === "offline") return 31;
  if (status === "reconnecting" || status === "paused" || status === "connecting") return 33;
  return 33;
}

function sanitizeInline(text: string): string {
  const stripped = replaceControlCharacters(stripTerminalSequences(text));
  return stripped.replace(/\s+/g, " ").trim();
}

function sanitizeLine(text: string): string {
  const withTabs = text.replace(/\t/g, "  ");
  return replaceControlCharacters(stripTerminalSequences(withTabs)).replace(/\s+$/, "");
}

function sanitizeLines(text: string): string[] {
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n").map((line) => sanitizeLine(line));
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function sanitizeBlock(text: string): string {
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n").map((line) => sanitizeLine(line));
  while (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines.join("\n");
}

function formatClock(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function colorDiffLine(line: string, color: boolean): string {
  if (!color) return line;
  if (line.startsWith("+++") || line.startsWith("---")) {
    return styleBold(styleFg(line, 36, true), true);
  }
  if (line.startsWith("@@")) return styleFg(line, 36, true);
  if (line.startsWith("+")) return styleFg(line, 32, true);
  if (line.startsWith("-")) return styleFg(line, 31, true);
  return line;
}

function isCommandTool(tool: string): boolean {
  return tool === "exec" || tool === "start_process";
}

function isEditTool(tool: string): boolean {
  return tool === "write" || tool === "edit";
}

function commandTextFor(entry: AuditCallEntry): string {
  const fromArgs = typeof entry.args.command === "string" ? entry.args.command : "";
  const raw = fromArgs.length > 0 ? fromArgs : entry.summary;
  return sanitizeBlock(raw);
}

function earlierLinesHint(remaining: number, color: boolean): string {
  return styleDim(`… ${remaining} earlier lines (z pager)`, color);
}

function limitedCommandLines(
  source: string[],
  maxLines: number,
  color: boolean,
  totalLines = source.length
): string[] {
  if (maxLines <= 0 || source.length === 0) return [];
  if (source.length <= maxLines && totalLines <= source.length) return source;
  const keep = Math.max(0, maxLines - 1);
  const visible = keep === 0 ? [] : source.slice(-keep);
  const earlier = Math.max(0, totalLines - visible.length);
  const out: string[] = [];
  if (earlier > 0) out.push(earlierLinesHint(earlier, color));
  out.push(...visible);
  return out.slice(-maxLines);
}

function diffStatsOf(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of sanitizeLines(diff)) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) additions++;
    else if (line.startsWith("-")) deletions++;
  }
  return { additions, deletions };
}

function lineBudget(maxLines: number): number {
  return Number.isFinite(maxLines) ? Math.max(1, Math.floor(maxLines)) : Number.MAX_SAFE_INTEGER;
}

function moreLinesHint(remaining: number, color: boolean): string {
  return styleDim(`… ${remaining} more lines (ctrl+g for $EDITOR)`, color);
}

function truncateLines(lines: string[], maxLines: number, color: boolean): string[] {
  if (!Number.isFinite(maxLines) || lines.length <= maxLines) return lines;
  if (maxLines <= 1) return lines.slice(0, Math.max(0, maxLines));
  const keep = maxLines - 1;
  return [
    ...lines.slice(0, keep),
    moreLinesHint(lines.length - keep, color),
  ];
}

function limitedSourceLines(
  source: string[],
  maxLines: number,
  color: boolean,
  isDiff: boolean,
  totalLines = source.length
): string[] {
  if (maxLines <= 0 || source.length === 0) return [];
  const render = (line: string): string => (isDiff ? colorDiffLine(line, color) : line);
  if (source.length <= maxLines && totalLines <= source.length) return source.map(render);
  const keep = Math.max(0, maxLines - 1);
  const visible = source.slice(0, keep).map(render);
  const remaining = Math.max(0, totalLines - visible.length);
  if (remaining > 0) visible.push(moreLinesHint(remaining, color));
  return visible;
}

function expandedArgsText(entry: AuditCallEntry): string | undefined {
  if (isCommandTool(entry.tool)) return undefined;
  const parts: string[] = [];
  for (const key of EXPANDED_ARG_KEYS) {
    const value = entry.args[key];
    if (value === undefined || value === null) continue;
    if (typeof value === "string" && value.trim().length === 0) continue;
    let rendered: string;
    if (typeof value === "string") rendered = value;
    else if (typeof value === "number" || typeof value === "boolean") rendered = String(value);
    else {
      try {
        rendered = JSON.stringify(value) ?? "";
      } catch {
        rendered = "";
      }
    }
    const clean = sanitizeInline(rendered);
    if (clean.length > 0) parts.push(`${key}=${clean}`);
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

export function formatWorkspaceForFooter(
  roots: readonly string[],
  home: string | undefined = os.homedir()
): string {
  const first = roots[0];
  if (first === undefined) return "";
  const clean = sanitizeInline(first);
  if (clean.length === 0) return "";
  let label = clean;
  if (home && path.isAbsolute(clean)) {
    const resolvedWs = path.resolve(clean);
    const resolvedHome = path.resolve(home);
    const rel = path.relative(resolvedHome, resolvedWs);
    const insideHome =
      rel === "" ||
      (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
    if (insideHome) {
      label = rel === "" ? "~" : `~${path.sep}${rel}`;
    }
  }
  return roots.length > 1 ? `${label} (+${roots.length - 1})` : label;
}

function paintCardLine(
  line: string,
  width: number,
  selected: boolean,
  status: CallRowStatus,
  color: boolean
): string {
  if (width <= 1) return fitLine(line, width);
  const contentWidth = width - 1;
  const padX = cardPadX(width);
  const innerWidth = Math.max(1, contentWidth - padX * 2);
  const fitted = fitLine(line, innerWidth);
  const innerPadded = padToWidth(fitted, innerWidth);
  const padded = `${" ".repeat(padX)}${innerPadded}${" ".repeat(padX)}`;
  const tinted = styleBgRgb(padded, selected ? SELECTED_BG_RGB : STATUS_BG_RGB[status], color);
  const gutter = selected ? selectGutter(color) : " ";
  return `${gutter}${tinted}`;
}

/** Pure state and rendering for the inline audit TUI; kept separate for unit tests. */
export class AuditState {
  readonly entries: AuditCallEntry[] = [];
  filter = "";
  filterMode = false;
  paused = false;
  readOnly = false;
  wsStatus: WsStatus = "connecting";
  deviceName = "";
  workspaceRoots: readonly string[] = [];
  expandedId: string | null = null;
  expandAll = false;
  pagerOpen = false;

  constructor(options: { readOnly?: boolean } = {}) {
    if (options.readOnly !== undefined) this.readOnly = options.readOnly;
  }

  private selectedId: string | null = null;
  private following = true;
  private pagerCallId: string | null = null;
  private pagerScroll = 0;
  private pagerFollow = false;
  private pagerMaxScroll = 0;
  private pagerCache: {
    callId: string;
    kind: "diff" | "output";
    lines: string[];
    totalLines: number;
  } | null = null;
  private renderedCardRows: Array<{ callId: string; startRow: number; endRow: number }> = [];
  private readonly spool = new TuiSpool();

  get isFollowing(): boolean {
    return this.following;
  }

  applyToolStart(event: ToolStartEvent): void {
    const existing = this.entries.find((entry) => entry.callId === event.callId);
    if (existing) {
      existing.tool = event.tool;
      existing.summary = event.summary;
      existing.args = event.args;
      existing.startedAt = event.startedAt;
      existing.status = "running";
      existing.liveOutput = undefined;
      existing.liveTotalLines = undefined;
      existing.exitCode = undefined;
      existing.exitLabel = undefined;
      if (this.pagerCache?.callId === event.callId) this.pagerCache = null;
    } else {
      this.entries.push({
        callId: event.callId,
        tool: event.tool,
        summary: event.summary,
        args: event.args,
        startedAt: event.startedAt,
        status: "running",
      });
      if (this.entries.length > MAX_ENTRIES) {
        this.entries.splice(0, this.entries.length - MAX_ENTRIES);
      }
    }
    this.reconcile();
  }

  applyToolOutput(event: ToolOutputEvent): void {
    const entry = this.entries.find((candidate) => candidate.callId === event.callId);
    if (!entry || entry.status !== "running") return;
    entry.liveOutput = event.output;
    entry.liveTotalLines = event.totalLines;
  }

  applyToolEnd(event: ToolEndEvent): void {
    const entry = this.entries.find((candidate) => candidate.callId === event.callId);
    if (entry) {
      entry.status = event.status;
      entry.durationMs = event.durationMs;
      entry.endedAt = entry.startedAt + event.durationMs;
      entry.resultPreview = event.resultPreview;
      if (event.diff !== undefined) entry.diff = event.diff;
      if (event.output !== undefined) entry.output = event.output;
      entry.exitCode = event.exitCode;
      entry.exitLabel = event.exitLabel;
      entry.liveOutput = undefined;
      entry.liveTotalLines = undefined;
      if (this.pagerCache?.callId === event.callId) this.pagerCache = null;
      this.maybeSpool(entry);
    }
    this.reconcile();
  }

  private maybeSpool(entry: AuditCallEntry): void {
    maybeSpoolEntry(entry, this.spool);
  }

  /** Write a snapshot for ctrl+g; the caller removes the file after the editor exits. */
  writeSnapshotFile(callId: string, content: string): string {
    return this.spool.writeSnapshot(callId, content);
  }

  /** Remove the per-run temp directory and any spool/snapshot files. */
  cleanupSpool(): void {
    this.spool.cleanup();
  }

  applyWsStatus(event: WsStatusEvent): void {
    this.wsStatus = event.status;
    if (event.device.name.length > 0) this.deviceName = event.device.name;
  }

  applyPaused(event: DaemonPausedEvent): void {
    this.paused = event.paused;
  }

  filtered(): AuditCallEntry[] {
    const terms = this.filter
      .toLowerCase()
      .split(/\s+/)
      .filter((term) => term.length > 0);
    if (terms.length === 0) return [...this.entries];
    return this.entries.filter((entry) => {
      const haystack = `${entry.tool} ${entry.summary} ${entry.status}`.toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  }

  selected(): AuditCallEntry | undefined {
    const list = this.filtered();
    if (list.length === 0) return undefined;
    if (this.following) return list[list.length - 1];
    const found = list.find((entry) => entry.callId === this.selectedId);
    return found ?? list[list.length - 1];
  }

  private reconcile(): void {
    if (
      this.expandedId !== null &&
      !this.entries.some((entry) => entry.callId === this.expandedId)
    ) {
      this.expandedId = null;
    }
    if (
      this.pagerOpen &&
      this.pagerCallId !== null &&
      !this.entries.some((entry) => entry.callId === this.pagerCallId)
    ) {
      this.pagerOpen = false;
      this.pagerCallId = null;
      this.pagerScroll = 0;
      this.pagerFollow = false;
      this.pagerMaxScroll = 0;
      this.pagerCache = null;
    }
    const list = this.filtered();
    if (list.length === 0) {
      this.selectedId = null;
      this.following = true;
      return;
    }
    if (this.following) {
      this.selectedId = list[list.length - 1]!.callId;
      return;
    }
    if (this.selectedId === null || !list.some((entry) => entry.callId === this.selectedId)) {
      this.selectedId = list[list.length - 1]!.callId;
      this.following = true;
    }
  }

  moveSelection(delta: number): void {
    if (!this.expandAll && this.expandedId !== null) {
      this.expandedId = null;
    }
    const list = this.filtered();
    if (list.length === 0) {
      this.selectedId = null;
      return;
    }
    let index = this.following
      ? list.length - 1
      : list.findIndex((entry) => entry.callId === this.selectedId);
    if (index < 0) index = list.length - 1;
    const next = Math.max(0, Math.min(list.length - 1, index + delta));
    this.selectedId = list[next]!.callId;
    this.following = next === list.length - 1;
  }

  enterFilter(): void {
    this.filterMode = true;
    this.filter = "";
    this.following = true;
    this.selectedId = null;
    this.reconcile();
  }

  exitFilter(clear: boolean): void {
    this.filterMode = false;
    if (clear) {
      this.filter = "";
      this.following = true;
      this.selectedId = null;
      this.reconcile();
    }
  }

  setFilter(value: string): void {
    if (this.filter === value) return;
    this.filter = value;
    this.following = true;
    this.selectedId = null;
    this.reconcile();
  }

  appendFilter(text: string): void {
    if (text.length === 0) return;
    this.setFilter(this.filter + text);
  }

  backspaceFilter(): void {
    const chars = Array.from(this.filter);
    chars.pop();
    this.setFilter(chars.join(""));
  }

  /** Return the callId of the card rendered at the given viewport row, if any. */
  cardAtRow(row: number): string | undefined {
    for (const item of this.renderedCardRows) {
      if (row >= item.startRow && row < item.endRow) return item.callId;
    }
    return undefined;
  }

  /**
   * Handle a left click at a viewport row:
   * - Clicking an unselected card selects it (collapsing any other expanded card in compact mode).
   * - Clicking an already-selected collapsed card expands it.
   * - Clicking an already-selected expanded card collapses it.
   */
  clickRow(row: number): boolean {
    if (this.pagerOpen) return false;
    const callId = this.cardAtRow(row);
    if (callId === undefined) return false;
    const list = this.filtered();
    const index = list.findIndex((entry) => entry.callId === callId);
    if (index < 0) return false;

    const current = this.selected();
    if (current?.callId !== callId) {
      if (!this.expandAll && this.expandedId !== null) {
        this.expandedId = null;
      }
      this.selectedId = callId;
      this.following = index === list.length - 1;
      return true;
    }

    if (this.expandedId === callId) {
      this.expandedId = null;
    } else if (this.expandAll) {
      this.expandAll = false;
      this.expandedId = null;
    } else {
      this.expandedId = callId;
      this.following = index === list.length - 1;
    }
    return true;
  }

  /** Expand or collapse the selected card inline. */
  toggleExpand(): void {
    const entry = this.selected();
    if (entry === undefined) return;
    this.expandedId = this.expandedId === entry.callId ? null : entry.callId;
  }

  /** Global ctrl+o expansion toggle for all visible cards. */
  toggleExpandAll(): void {
    this.expandAll = !this.expandAll;
    if (!this.expandAll) this.expandedId = null;
  }

  /** Entry to inspect in $EDITOR, including the pager's open call. */
  inspectionEntry(): AuditCallEntry | undefined {
    if (this.pagerOpen && this.pagerCallId !== null) {
      return this.entries.find((entry) => entry.callId === this.pagerCallId);
    }
    return this.selected();
  }

  collapseExpanded(): void {
    this.expandedId = null;
  }

  togglePager(): void {
    if (this.pagerOpen) {
      this.pagerOpen = false;
      this.pagerCallId = null;
      this.pagerScroll = 0;
      this.pagerFollow = false;
      this.pagerMaxScroll = 0;
      this.pagerCache = null;
      return;
    }
    const entry = this.selected();
    if (entry === undefined) return;
    this.pagerOpen = true;
    this.pagerCallId = entry.callId;
    this.pagerScroll = 0;
    this.pagerMaxScroll = 0;
    this.pagerCache = null;
    this.pagerFollow = isCommandTool(entry.tool);
  }

  scrollPager(delta: number): void {
    if (!this.pagerOpen) return;
    const entry =
      this.pagerCallId !== null
        ? this.entries.find((candidate) => candidate.callId === this.pagerCallId)
        : undefined;
    const command = entry !== undefined && isCommandTool(entry.tool);
    const base = this.pagerFollow ? this.pagerMaxScroll : this.pagerScroll;
    // Only leave follow mode when scrolling up actually moves away from the tail.
    if (command && delta < 0 && base > 0) this.pagerFollow = false;
    const next = Math.max(0, base + delta);
    if (command && delta > 0 && next >= this.pagerMaxScroll) {
      this.pagerFollow = true;
      this.pagerScroll = this.pagerMaxScroll;
    } else {
      this.pagerScroll = next;
    }
  }

  hasRunning(): boolean {
    return this.entries.some((entry) => entry.status === "running");
  }

  renderLines(width: number, options: RenderOptions = {}): string[] {
    const safeWidth = Math.max(1, width);
    const requestedRows = options.rows ?? MIN_ROWS;
    const rows = Number.isFinite(requestedRows)
      ? Math.max(1, Math.floor(requestedRows))
      : MIN_ROWS;
    const color = options.color ?? true;
    const now = options.now ?? Date.now();

    const pagerEntry =
      this.pagerOpen && this.pagerCallId !== null
        ? this.entries.find((entry) => entry.callId === this.pagerCallId)
        : undefined;
    if (pagerEntry !== undefined) {
      this.renderedCardRows = [];
      return this.renderPager(pagerEntry, safeWidth, rows, color, now);
    }

    const list = this.filtered();
    const total = this.entries.length;
    const twoRowFooter = !this.filterMode && rows >= 6;
    const footerLines = this.mainFooterLines(
      list.length,
      total,
      safeWidth,
      color,
      twoRowFooter
    );
    let remainingRows = rows - footerLines.length;
    const filterRows = this.filterMode && remainingRows >= 1 ? 1 : 0;
    remainingRows -= filterRows;
    const separatorRows = remainingRows >= 2 ? 1 : 0;
    const contentRows = Math.max(0, remainingRows - separatorRows);
    const out: string[] = [];
    if (contentRows > 0) {
      const streamLines = this.renderStream(
        list,
        this.selected(),
        safeWidth,
        contentRows,
        color,
        now
      );
      for (let index = 0; index < contentRows; index++) {
        out.push(streamLines[index] ?? " ".repeat(safeWidth));
      }
    } else {
      this.renderedCardRows = [];
    }
    if (separatorRows === 1) {
      out.push(this.separatorLine(rows, safeWidth, color));
    }
    if (filterRows === 1) {
      out.push(this.filterPromptLine(list.length, total, safeWidth, color));
    }
    for (const line of footerLines) {
      out.push(line);
    }
    return out.slice(-rows);
  }

  private separatorLine(rows: number, width: number, color: boolean): string {
    if (rows >= 8) return styleDim("─".repeat(width), color);
    return "";
  }

  private filterPromptLine(
    shown: number,
    total: number,
    width: number,
    color: boolean
  ): string {
    if (width < 3) {
      const marker = styleFg(">", 36, color);
      return visibleWidth(marker) <= width ? marker : "";
    }
    const query = sanitizeInline(this.filter);
    const cursor = `${CURSOR_MARKER}${renderFakeCursor(" ")}`;
    const matchText = `${shown}/${total} matches`;
    const matchWidth = visibleWidth(matchText);
    const showMatches = matchWidth + 4 <= width;
    const maxLeft = showMatches ? Math.max(0, width - matchWidth - 1) : width;
    const queryWidth = Math.max(0, maxLeft - 3);
    const fittedQuery = truncateToWidth(query, queryWidth, "…", false);
    const left = `${styleFg(">", 36, color)} ${fittedQuery}${cursor}`;
    if (!showMatches) return left;
    const right = styleDim(matchText, color);
    const gap = Math.max(1, width - visibleWidth(left) - matchWidth);
    const combined = `${left}${" ".repeat(gap)}${right}`;
    return visibleWidth(combined) <= width ? combined : left;
  }

  private footerStatusRow(
    details: readonly { text: string; priority: number }[],
    width: number,
    color: boolean
  ): string {
    const status = this.paused ? "paused" : this.wsStatus;
    const device = sanitizeInline(this.deviceName) || "device";
    const workspace = formatWorkspaceForFooter(this.workspaceRoots);
    const code = statusColorCode(status);
    const sep = styleDim(" · ", color);
    const statusSegment = `${styleDim(device, color)}${sep}${styleFg(status, code, color)}`;

    // Keep the device/status cluster pinned to the right edge; include as many
    // optional detail groups as fit, dropping whole low-priority groups first.
    const indexed = details.map((detail, order) => ({ ...detail, order }));
    const withStatus = (parts: typeof indexed): string =>
      parts
        .map((part) => part.text)
        .concat(statusSegment)
        .join(sep);
    let selected: typeof indexed = [];
    if (indexed.length > 0 && visibleWidth(withStatus(indexed)) <= width) {
      selected = indexed;
    } else {
      const byPriority = [...indexed].sort(
        (left, right) => right.priority - left.priority || left.order - right.order
      );
      for (const detail of byPriority) {
        const candidate = [...selected, detail].sort((left, right) => left.order - right.order);
        if (visibleWidth(withStatus(candidate)) <= width) selected = candidate;
      }
    }
    const right = selected.length > 0 ? withStatus(selected) : statusSegment;

    const rightWidth = visibleWidth(right);
    if (rightWidth >= width) return fitLine(right, width);
    const maxLeft = Math.max(0, width - rightWidth - 1);
    const left =
      workspace.length > 0
        ? styleDim(truncateToWidth(workspace, maxLeft, "…", false), color)
        : "";
    return pinRight(left, right, width);
  }

  private mainFooterLines(
    shown: number,
    total: number,
    width: number,
    color: boolean,
    twoRow: boolean
  ): string[] {
    const errors = this.entries.filter(
      (entry) => entry.status === "error" || entry.status === "blocked"
    ).length;
    const details: Array<{ text: string; priority: number }> = [
      { text: styleDim(`${shown}/${total}`, color), priority: 70 },
    ];
    if (errors > 0) {
      details.push({ text: styleFg(`${errors} err`, 31, color), priority: 90 });
    }
    if (this.expandAll) {
      details.push({ text: styleFg("expanded", 36, color), priority: 40 });
    }
    if (this.readOnly) {
      details.push({ text: styleFg("read-only", 36, color), priority: 100 });
    }
    const statusRow = this.footerStatusRow(details, width, color);
    if (!twoRow) return [statusRow];
    return [statusRow, footerHintLine(MAIN_FOOTER_HINTS, width, color)];
  }

  private renderPager(
    entry: AuditCallEntry,
    width: number,
    rows: number,
    color: boolean,
    now: number
  ): string[] {
    const content = this.buildPagerLines(entry, width, color, now);
    const twoRow = rows >= 6;
    const footerCount = twoRow ? 2 : 1;
    const remainingRows = Math.max(0, rows - footerCount);
    const separatorRows = remainingRows >= 2 ? 1 : 0;
    const bodyRows = Math.max(0, remainingRows - separatorRows);
    const maxScroll = Math.max(0, content.length - Math.max(1, bodyRows));
    this.pagerMaxScroll = maxScroll;
    const scroll = this.pagerFollow
      ? maxScroll
      : Math.max(0, Math.min(maxScroll, this.pagerScroll));
    this.pagerScroll = scroll;

    const startLine = content.length === 0 ? 0 : scroll + 1;
    const endLine = Math.min(content.length, scroll + bodyRows);
    const pagerDetail = `${styleDim("pager", color)}${styleDim(" · ", color)}${styleDim(`L${startLine}-${endLine}/${content.length}`, color)}`;
    const footerLines = [
      this.footerStatusRow([{ text: pagerDetail, priority: 100 }], width, color),
    ];
    if (twoRow) footerLines.push(footerHintLine(PAGER_FOOTER_HINTS, width, color));

    const out: string[] = [];
    for (let index = 0; index < bodyRows; index++) {
      out.push(fitLine(content[scroll + index] ?? "", width));
    }
    if (separatorRows === 1) out.push(this.separatorLine(rows, width, color));
    for (const line of footerLines) out.push(line);
    return out.slice(-rows);
  }

  private renderStream(
    list: AuditCallEntry[],
    selectedEntry: AuditCallEntry | undefined,
    width: number,
    contentRows: number,
    color: boolean,
    now: number
  ): string[] {
    this.renderedCardRows = [];
    if (list.length === 0) {
      const message =
        this.filter.trim().length > 0 ? "(no matching calls)" : "Waiting for tool calls...";
      return [fitLine(styleDim(`  ${message}`, color), width)];
    }

    const contentWidth =
      width <= 1 ? width : Math.max(1, width - 1 - cardPadX(width) * 2);
    const selectedIndex =
      selectedEntry !== undefined
        ? Math.max(0, list.findIndex((entry) => entry.callId === selectedEntry.callId))
        : list.length - 1;
    const cache = new Map<number, string[]>();
    const linesFor = (index: number): string[] => {
      let lines = cache.get(index);
      if (lines === undefined) {
        const entry = list[index]!;
        const expanded = this.expandAll || entry.callId === this.expandedId;
        let maxLines = Number.POSITIVE_INFINITY;
        if (expanded) {
          const viewportCap = Math.max(1, contentRows - 2);
          if (this.expandAll && entry.callId !== this.expandedId) {
            maxLines = Math.min(
              index === selectedIndex
                ? EXPAND_ALL_SELECTED_MAX_LINES
                : EXPAND_ALL_CARD_MAX_LINES,
              viewportCap
            );
          } else {
            maxLines = viewportCap;
          }
        }
        const inner = this.buildCardLines(
          entry,
          contentWidth,
          color,
          now,
          expanded,
          maxLines
        );
        // Pi-style padded rectangle block: top and bottom breathing room inside the tint.
        lines = ["", ...inner, ""];
        cache.set(index, lines);
      }
      return lines;
    };
    const paint = (index: number, out: string[]): void => {
      const entry = list[index]!;
      const selected = selectedEntry !== undefined && entry.callId === selectedEntry.callId;
      const startRow = out.length;
      for (const line of linesFor(index)) {
        out.push(paintCardLine(line, width, selected, entry.status, color));
      }
      const endRow = Math.min(contentRows, out.length);
      if (startRow < contentRows && endRow > startRow) {
        this.renderedCardRows.push({ callId: entry.callId, startRow, endRow });
      }
    };

    if (this.following) {
      const included: number[] = [];
      let used = 0;
      for (let index = list.length - 1; index >= 0; index--) {
        const height = linesFor(index).length;
        const separator = included.length > 0 ? 1 : 0;
        if (included.length > 0 && used + separator + height > contentRows) break;
        included.unshift(index);
        used += separator + height;
        if (used >= contentRows) break;
      }
      const flat: string[] = [];
      for (let position = 0; position < included.length; position++) {
        if (position > 0) flat.push("");
        paint(included[position]!, flat);
      }
      return flat.slice(0, contentRows);
    }

    const selectedLines = linesFor(selectedIndex);
    if (selectedLines.length >= contentRows) {
      const selectedItem = list[selectedIndex]!;
      this.renderedCardRows.push({
        callId: selectedItem.callId,
        startRow: 0,
        endRow: contentRows,
      });
      return selectedLines
        .slice(0, contentRows)
        .map((line) => paintCardLine(line, width, true, selectedItem.status, color));
    }

    const above: Array<{ index: number; lines: string[] }> = [];
    const below: Array<{ index: number; lines: string[] }> = [];
    let used = selectedLines.length;
    const halfBudget = Math.floor((contentRows - selectedLines.length) / 2);
    let aboveUsed = 0;
    for (let index = selectedIndex - 1; index >= 0; index--) {
      const lines = linesFor(index);
      const cost = 1 + lines.length;
      if (aboveUsed + cost > halfBudget) break;
      above.unshift({ index, lines });
      aboveUsed += cost;
      used += cost;
    }
    for (let index = selectedIndex + 1; index < list.length; index++) {
      const lines = linesFor(index);
      const cost = 1 + lines.length;
      if (used + cost > contentRows) break;
      below.push({ index, lines });
      used += cost;
    }
    for (let index = selectedIndex - 1 - above.length; index >= 0; index--) {
      const lines = linesFor(index);
      const cost = 1 + lines.length;
      if (used + cost > contentRows) break;
      above.unshift({ index, lines });
      used += cost;
    }

    const ordered: Array<{ index: number; selected: boolean }> = [];
    for (const item of above) ordered.push({ index: item.index, selected: false });
    ordered.push({ index: selectedIndex, selected: true });
    for (const item of below) ordered.push({ index: item.index, selected: false });
    const flat: string[] = [];
    for (let position = 0; position < ordered.length; position++) {
      if (position > 0) flat.push("");
      paint(ordered[position]!.index, flat);
    }
    return flat.slice(0, contentRows);
  }

  private spinnerFrame(now: number): string {
    const index =
      Math.floor(Math.max(0, now) / SPINNER_INTERVAL_MS) % SPINNER_FRAMES.length;
    return SPINNER_FRAMES[index]!;
  }

  private iconFor(entry: AuditCallEntry, now: number): string {
    if (entry.status === "running") return this.spinnerFrame(now);
    if (entry.status === "ok") return "✓";
    return "✗";
  }

  private styleIcon(icon: string, status: CallRowStatus, color: boolean): string {
    if (status === "ok") return styleFg(icon, 32, color);
    if (status === "running") return styleFg(icon, 36, color);
    if (status === "blocked") return styleFg(icon, 33, color);
    return styleFg(icon, 31, color);
  }

  private badgeFor(entry: AuditCallEntry, now: number, color: boolean): string {
    if (entry.status === "blocked") {
      return styleBold(styleFg("BLOCKED", 33, color), color);
    }
    if (entry.status === "running") {
      return styleFg(formatDuration(Math.max(0, now - entry.startedAt)), 36, color);
    }
    const duration = formatDuration(entry.durationMs ?? 0);
    if (isCommandTool(entry.tool)) {
      const label =
        entry.exitLabel ?? (entry.exitCode !== undefined ? `exit ${entry.exitCode}` : undefined);
      if (label !== undefined) {
        const exitStyled = styleFg(label, entry.exitCode === 0 ? 32 : 31, color);
        return `${exitStyled}${styleDim(` · ${duration}`, color)}`;
      }
    }
    if (isEditTool(entry.tool) && entry.diff !== undefined && entry.diff.length > 0) {
      const stats = diffStatsOf(entry.diff);
      return `${styleFg(`+${stats.additions}`, 32, color)}${styleDim(" / ", color)}${styleFg(`-${stats.deletions}`, 31, color)}${styleDim(` · ${duration}`, color)}`;
    }
    return styleDim(duration, color);
  }

  private entryOutputSource(entry: AuditCallEntry): string[] {
    if (isCommandTool(entry.tool) && entry.status === "running" && entry.liveOutput !== undefined) {
      return sanitizeLines(entry.liveOutput);
    }
    if (entry.output !== undefined && entry.output.length > 0) {
      return sanitizeLines(entry.output);
    }
    if (entry.resultPreview !== undefined && entry.resultPreview.length > 0) {
      return [sanitizeInline(entry.resultPreview)];
    }
    return [];
  }

  private sourceLineCount(entry: AuditCallEntry, isDiff: boolean, source: string[]): number {
    if (isDiff) return entry.diffSpool?.lineCount ?? source.length;
    if (
      isCommandTool(entry.tool) &&
      entry.status === "running" &&
      entry.liveTotalLines !== undefined
    ) {
      return Math.max(entry.liveTotalLines, source.length);
    }
    return entry.outputSpool?.lineCount ?? source.length;
  }

  private expandedArgsLine(entry: AuditCallEntry, color: boolean): string | undefined {
    const args = expandedArgsText(entry);
    return args === undefined ? undefined : styleDim(`  ${args}`, color);
  }

  private statusPreviewLine(entry: AuditCallEntry, color: boolean): string | undefined {
    if (entry.status !== "error" && entry.status !== "blocked") return undefined;
    const preview = sanitizeInline(entry.resultPreview ?? "");
    if (preview.length === 0) return undefined;
    return styleDim(`  ${preview}`, color);
  }

  private commandLines(
    entry: AuditCallEntry,
    width: number,
    color: boolean,
    leading: string
  ): string[] {
    const command = commandTextFor(entry);
    const prompt = styleFg("$ ", 36, color);
    const text = `${leading}${prompt}${command}`;
    return wrapTextWithAnsi(text, Math.max(1, width));
  }

  private buildCardLines(
    entry: AuditCallEntry,
    width: number,
    color: boolean,
    now: number,
    expanded: boolean,
    maxLines: number
  ): string[] {
    if (isCommandTool(entry.tool)) {
      return this.buildCommandCard(entry, width, color, now, expanded, maxLines);
    }
    if (isEditTool(entry.tool)) {
      return this.buildEditCard(entry, width, color, now, expanded, maxLines);
    }
    return this.buildCompactCard(entry, width, color, now, expanded, maxLines);
  }

  private buildCompactCard(
    entry: AuditCallEntry,
    width: number,
    color: boolean,
    now: number,
    expanded: boolean,
    maxLines: number
  ): string[] {
    const icon = this.styleIcon(this.iconFor(entry, now), entry.status, color);
    const tool = styleBold(sanitizeInline(entry.tool) || "tool", color);
    const summary = sanitizeInline(entry.summary);
    let left = `${icon} ${tool}`;
    if (summary.length > 0) left += ` ${summary}`;
    const badge = this.badgeFor(entry, now, color);
    const lines = [pinRight(left, badge, width)];
    if (!expanded) {
      const preview = this.statusPreviewLine(entry, color);
      if (preview !== undefined) lines.push(preview);
      return lines;
    }
    const budget = lineBudget(maxLines);
    const argsLine = this.expandedArgsLine(entry, color);
    if (argsLine !== undefined && lines.length < budget) lines.push(argsLine);
    const remaining = Math.max(0, budget - lines.length);
    const cap = Math.min(remaining, EXPAND_MAX_OUTPUT_LINES);
    if (cap > 0) {
      const source = this.entryOutputSource(entry);
      if (source.length > 0) {
        lines.push(
          ...limitedSourceLines(
            source,
            cap,
            color,
            false,
            this.sourceLineCount(entry, false, source)
          )
        );
      }
    }
    return lines;
  }

  private buildEditCard(
    entry: AuditCallEntry,
    width: number,
    color: boolean,
    now: number,
    expanded: boolean,
    maxLines: number
  ): string[] {
    const icon = this.styleIcon(this.iconFor(entry, now), entry.status, color);
    const tool = styleBold(sanitizeInline(entry.tool) || "tool", color);
    const summary = sanitizeInline(entry.summary);
    let left = `${icon} ${tool}`;
    if (summary.length > 0) left += ` ${summary}`;
    const badge = this.badgeFor(entry, now, color);
    const lines = [pinRight(left, badge, width)];
    const diffLines =
      entry.diff !== undefined && entry.diff.length > 0 ? sanitizeLines(entry.diff) : [];

    if (!expanded) {
      if (diffLines.length > 0) {
        lines.push(
          ...limitedSourceLines(
            diffLines,
            DIFF_PREVIEW_LINES,
            color,
            true,
            this.sourceLineCount(entry, true, diffLines)
          )
        );
      } else {
        const preview = this.statusPreviewLine(entry, color);
        if (preview !== undefined) lines.push(preview);
      }
      return lines;
    }

    const budget = lineBudget(maxLines);
    const argsLine = this.expandedArgsLine(entry, color);
    if (argsLine !== undefined && lines.length < budget) lines.push(argsLine);
    const remaining = Math.max(0, budget - lines.length);
    const cap = Math.min(remaining, EXPAND_MAX_OUTPUT_LINES);
    if (cap <= 0) return lines;
    if (diffLines.length > 0) {
      lines.push(
        ...limitedSourceLines(
          diffLines,
          cap,
          color,
          true,
          this.sourceLineCount(entry, true, diffLines)
        )
      );
    } else {
      const source = this.entryOutputSource(entry);
      if (source.length > 0) {
        lines.push(
          ...limitedSourceLines(
            source,
            cap,
            color,
            false,
            this.sourceLineCount(entry, false, source)
          )
        );
      } else {
        const preview = this.statusPreviewLine(entry, color);
        if (preview !== undefined) lines.push(preview);
      }
    }
    return lines;
  }

  private buildCommandCard(
    entry: AuditCallEntry,
    width: number,
    color: boolean,
    now: number,
    expanded: boolean,
    maxLines: number
  ): string[] {
    const icon = this.styleIcon(this.iconFor(entry, now), entry.status, color);
    const badge = this.badgeFor(entry, now, color);
    const badgeWidth = visibleWidth(badge);
    const wrapWidth = Math.max(1, width - badgeWidth - 1);
    const rawLines = this.commandLines(entry, wrapWidth, color, `${icon} `);

    if (!expanded) {
      let lines = rawLines;
      if (lines.length > COMMAND_PREVIEW_LINES) {
        lines = lines.slice(0, COMMAND_PREVIEW_LINES);
        const last = lines.length - 1;
        lines[last] = truncateToWidth(`${lines[last] ?? ""} …`, width, "…", false);
      }
      lines[0] = pinRight(lines[0] ?? "", badge, width);
      const preview = this.statusPreviewLine(entry, color);
      if (preview !== undefined) lines.push(preview);
      return lines;
    }

    const budget = lineBudget(maxLines);
    const lines = truncateLines(rawLines, budget, color);
    if (lines.length > 0) lines[0] = pinRight(lines[0]!, badge, width);
    if (lines.length < budget) {
      const remaining = Math.min(budget - lines.length, EXPAND_MAX_OUTPUT_LINES);
      if (remaining > 0) {
        const source = this.entryOutputSource(entry);
        if (source.length > 0) {
          lines.push(
            ...limitedCommandLines(
              source,
              remaining,
              color,
              this.sourceLineCount(entry, false, source)
            )
          );
        }
      }
    }
    return lines;
  }

  private pagerSourceLines(
    entry: AuditCallEntry,
    isDiff: boolean
  ): { lines: string[]; totalLines: number } {
    const spool = isDiff ? entry.diffSpool : entry.outputSpool;
    if (!isDiff && isCommandTool(entry.tool) && entry.status === "running") {
      const lines = sanitizeLines(entry.liveOutput ?? "");
      return {
        lines,
        totalLines: Math.max(entry.liveTotalLines ?? lines.length, lines.length),
      };
    }
    if (spool !== undefined) {
      const kind = isDiff ? "diff" : "output";
      if (this.pagerCache?.callId === entry.callId && this.pagerCache.kind === kind) {
        return { lines: this.pagerCache.lines, totalLines: this.pagerCache.totalLines };
      }
      try {
        const raw = fs.readFileSync(spool.path, "utf8");
        const lines = sanitizeLines(raw);
        this.pagerCache = { callId: entry.callId, kind, lines, totalLines: lines.length };
        return { lines, totalLines: lines.length };
      } catch {
        // Fall back to the bounded preview when the spool file is unavailable.
      }
    }
    if (isDiff) {
      const lines = entry.diff !== undefined ? sanitizeLines(entry.diff) : [];
      return { lines, totalLines: spool?.lineCount ?? lines.length };
    }
    const source = this.entryOutputSource(entry);
    return { lines: source, totalLines: this.sourceLineCount(entry, false, source) };
  }

  private buildPagerLines(
    entry: AuditCallEntry,
    width: number,
    color: boolean,
    now: number
  ): string[] {
    const icon = this.styleIcon(this.iconFor(entry, now), entry.status, color);
    const tool = styleBold(sanitizeInline(entry.tool) || "tool", color);
    const summary = sanitizeInline(entry.summary);
    const badge = this.badgeFor(entry, now, color);
    let left = `${icon} ${tool}`;
    if (!isCommandTool(entry.tool) && summary.length > 0) left += ` ${summary}`;
    const lines = [pinRight(left, badge, width)];
    if (isCommandTool(entry.tool)) {
      lines.push(...this.commandLines(entry, width, color, ""));
    }
    const hasDiff =
      (entry.diff !== undefined && entry.diff.length > 0) || entry.diffSpool !== undefined;
    if (hasDiff) {
      const { lines: diffLines, totalLines } = this.pagerSourceLines(entry, true);
      for (const line of diffLines) {
        lines.push(colorDiffLine(line, color));
      }
      const remaining = totalLines - diffLines.length;
      if (remaining > 0) lines.push(moreLinesHint(remaining, color));
    } else {
      const { lines: source, totalLines } = this.pagerSourceLines(entry, false);
      const liveRunning = isCommandTool(entry.tool) && entry.status === "running";
      if (liveRunning) {
        const earlier = Math.max(0, totalLines - source.length);
        if (earlier > 0) lines.push(styleDim(`… ${earlier} earlier lines (live tail)`, color));
        lines.push(...source);
      } else {
        lines.push(...source);
        const remaining = totalLines - source.length;
        if (remaining > 0) lines.push(moreLinesHint(remaining, color));
      }
    }
    return lines;
  }
}

export interface AuditTuiOptions {
  events: DaemonEventBus;
  deviceName?: string;
  workspaceRoots?: readonly string[];
  readOnly?: boolean;
  color?: boolean;
  onTogglePause: () => void;
  onKillCall: (callId: string) => void;
  onQuit: () => void;
}

export interface AuditComponentHandlers {
  state: AuditState;
  rows: () => number;
  color: () => boolean;
  onChange: () => void;
  onTogglePause: () => void;
  onKillCall: (callId: string) => void;
  onQuit: () => void;
  onOpenEditor?: () => void;
}

function filterInputText(data: string): string {
  const paste = /^\x1b\[200~([\s\S]*)\x1b\[201~$/.exec(data);
  const source = paste ? paste[1] ?? "" : data;
  if (!paste && source.startsWith("\x1b")) return "";
  return source.replace(/[\x00-\x1f\x7f]/g, "");
}

export class AuditComponent implements Component {
  constructor(private readonly handlers: AuditComponentHandlers) {}

  render(width: number): readonly string[] {
    return this.handlers.state.renderLines(width, {
      rows: this.handlers.rows(),
      color: this.handlers.color(),
    });
  }

  invalidate(): void {
    // Render output is derived from current state on every frame.
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const { state } = this.handlers;
    if (event.type === "wheel") {
      const delta = event.wheelDelta ?? 0;
      if (delta === 0) return undefined;
      if (state.pagerOpen) {
        state.scrollPager(delta);
      } else {
        state.moveSelection(delta > 0 ? 1 : -1);
      }
      this.handlers.onChange();
      return { handled: true };
    }
    // Follow Pi's MouseRegion pattern: only consume `click` (not `press`),
    // so click-and-drag still falls through to TuiAltScreen's native text selection.
    if (event.type === "click" && event.button === "left") {
      if (!state.pagerOpen && state.clickRow(event.y)) {
        this.handlers.onChange();
        return { handled: true };
      }
      return undefined;
    }
    return undefined;
  }

  handleInput(data: string): void {
    const { state } = this.handlers;
    if (matchesKey(data, "ctrl+c")) {
      this.handlers.onQuit();
      return;
    }
    if (!state.filterMode && matchesKey(data, "ctrl+g")) {
      this.handlers.onOpenEditor?.();
      return;
    }

    if (state.pagerOpen) {
      if (matchesKey(data, "escape") || matchesKey(data, "z")) {
        state.togglePager();
        this.handlers.onChange();
        return;
      }
      if (matchesKey(data, "q")) {
        this.handlers.onQuit();
        return;
      }
      const page = Math.max(1, this.handlers.rows() - 2);
      if (matchesKey(data, "j") || matchesKey(data, "down")) {
        state.scrollPager(1);
        this.handlers.onChange();
        return;
      }
      if (matchesKey(data, "k") || matchesKey(data, "up")) {
        state.scrollPager(-1);
        this.handlers.onChange();
        return;
      }
      if (matchesKey(data, "ctrl+d") || matchesKey(data, "pageDown")) {
        state.scrollPager(page);
        this.handlers.onChange();
        return;
      }
      if (matchesKey(data, "ctrl+u") || matchesKey(data, "pageUp")) {
        state.scrollPager(-page);
        this.handlers.onChange();
        return;
      }
      return;
    }

    if (state.filterMode) {
      if (matchesKey(data, "escape")) {
        state.exitFilter(true);
        this.handlers.onChange();
        return;
      }
      if (matchesKey(data, "enter")) {
        state.exitFilter(false);
        this.handlers.onChange();
        return;
      }
      if (matchesKey(data, "backspace") || matchesKey(data, "delete")) {
        state.backspaceFilter();
        this.handlers.onChange();
        return;
      }
      if (matchesKey(data, "up")) {
        state.moveSelection(-1);
        this.handlers.onChange();
        return;
      }
      if (matchesKey(data, "down")) {
        state.moveSelection(1);
        this.handlers.onChange();
        return;
      }
      const text = filterInputText(data);
      if (text.length > 0) {
        state.appendFilter(text);
        this.handlers.onChange();
      }
      return;
    }

    if (matchesKey(data, "q")) {
      this.handlers.onQuit();
      return;
    }
    if (matchesKey(data, "p")) {
      this.handlers.onTogglePause();
      return;
    }
    if (matchesKey(data, "x")) {
      const selected = state.selected();
      if (
        selected !== undefined &&
        (selected.tool === "exec" || selected.tool === "start_process")
      ) {
        this.handlers.onKillCall(selected.callId);
      }
      return;
    }
    if (matchesKey(data, "/")) {
      state.enterFilter();
      this.handlers.onChange();
      return;
    }
    if (matchesKey(data, "ctrl+o")) {
      state.toggleExpandAll();
      this.handlers.onChange();
      return;
    }
    if (matchesKey(data, "enter")) {
      state.toggleExpand();
      this.handlers.onChange();
      return;
    }
    if (matchesKey(data, "z")) {
      state.togglePager();
      this.handlers.onChange();
      return;
    }
    if (matchesKey(data, "escape")) {
      if (state.filter.length > 0) {
        state.setFilter("");
      } else if (state.expandedId !== null) {
        state.collapseExpanded();
      }
      this.handlers.onChange();
      return;
    }
    if (matchesKey(data, "up") || matchesKey(data, "k")) {
      state.moveSelection(-1);
      this.handlers.onChange();
      return;
    }
    if (matchesKey(data, "down") || matchesKey(data, "j")) {
      state.moveSelection(1);
      this.handlers.onChange();
      return;
    }
  }
}

/** Fullscreen alt-screen audit TUI (with mouse support) mounted by `shellbri daemon` / `connect`. */
export class AuditTui {
  readonly state = new AuditState();
  private readonly tui: TUI;
  private readonly component: AuditComponent;
  private readonly unsubscribers: Array<() => void> = [];
  private spinnerTimer: NodeJS.Timeout | null = null;
  private started = false;
  private stopped = false;
  private editorOpen = false;

  constructor(private readonly options: AuditTuiOptions) {
    if (options.deviceName !== undefined) this.state.deviceName = options.deviceName;
    if (options.workspaceRoots !== undefined) {
      this.state.workspaceRoots = [...options.workspaceRoots];
    }
    if (options.readOnly !== undefined) this.state.readOnly = options.readOnly;
    const terminal = new ProcessTerminal();
    this.tui = new TuiAltScreen(terminal, false, undefined, {
      mouse: true,
      wheelScrollLines: "auto",
    });
    this.component = new AuditComponent({
      state: this.state,
      rows: () => Math.max(1, terminal.rows),
      color: () => options.color ?? true,
      onChange: () => this.requestRender(),
      onTogglePause: () => options.onTogglePause(),
      onKillCall: (callId) => options.onKillCall(callId),
      onQuit: () => this.quit(),
      onOpenEditor: () => {
        void this.openEditor();
      },
    });
    this.tui.addChild(this.component);
    this.tui.setFocus(this.component);
    this.tui.addInputListener((data) => {
      if (matchesKey(data, "ctrl+c")) {
        this.quit();
        return { consume: true };
      }
      return undefined;
    });

    this.unsubscribers.push(
      options.events.on("ws:status", (event) => {
        this.state.applyWsStatus(event);
        this.requestRender();
      }),
      options.events.on("tool:start", (event) => {
        this.state.applyToolStart(event);
        this.syncSpinner();
        this.requestRender();
      }),
      options.events.on("tool:output", (event) => {
        this.state.applyToolOutput(event);
        this.requestRender();
      }),
      options.events.on("tool:end", (event) => {
        this.state.applyToolEnd(event);
        this.syncSpinner();
        this.requestRender();
      }),
      options.events.on("daemon:paused", (event) => {
        this.state.applyPaused(event);
        this.requestRender();
      })
    );
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.tui.start();
    this.tui.requestRender(true);
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.spinnerTimer !== null) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = null;
    }
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe();
    if (this.started && !this.editorOpen) this.tui.stop();
    this.state.cleanupSpool();
  }

  private requestRender(): void {
    if (this.stopped || this.editorOpen) return;
    this.tui.requestRender();
  }

  private async openEditor(): Promise<void> {
    if (this.editorOpen || this.stopped) return;
    const entry = this.state.inspectionEntry();
    if (entry === undefined) return;
    this.editorOpen = true;
    let snapshotPath: string;
    try {
      const snapshot = formatCallSnapshot(entry);
      snapshotPath = this.state.writeSnapshotFile(entry.callId, snapshot);
    } catch {
      this.editorOpen = false;
      return;
    }

    this.tui.stop();
    const command = resolveEditorCommand();
    const parts = command.split(" ").filter((part) => part.length > 0);
    const editor = parts[0] ?? (process.platform === "win32" ? "notepad" : "vi");
    const editorArgs = parts.slice(1);

    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      try {
        fs.rmSync(snapshotPath, { force: true });
      } catch {
        // Snapshot cleanup is best effort.
      }
      this.editorOpen = false;
      if (!this.stopped && this.started) {
        this.tui.start();
        this.tui.requestRender(true);
      }
    };

    try {
      const child = spawn(editor, [...editorArgs, snapshotPath], {
        stdio: "inherit",
        shell: process.platform === "win32",
      });
      child.once("error", finish);
      child.once("close", finish);
    } catch {
      finish();
    }
  }

  private syncSpinner(): void {
    if (this.state.hasRunning()) {
      if (this.spinnerTimer === null) {
        this.spinnerTimer = setInterval(() => this.requestRender(), SPINNER_INTERVAL_MS);
        this.spinnerTimer.unref?.();
      }
    } else if (this.spinnerTimer !== null) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = null;
    }
  }

  private quit(): void {
    if (this.stopped) return;
    this.stop();
    this.options.onQuit();
  }
}

export interface PlainLogOptions {
  readOnly?: boolean;
  workspaceRoots?: readonly string[];
  auditLogPath?: string;
}

/** Clean one-line stdout logger used when the TUI is unavailable or --plain is set. */
export function attachPlainLog(
  bus: DaemonEventBus,
  write: (line: string) => void = (line) => console.log(line),
  options: PlainLogOptions = {}
): () => void {
  const stamp = (): string => `[${formatClock(Date.now())}]`;
  if (options.readOnly !== undefined) {
    write(
      options.readOnly
        ? `${stamp()} read-only mode (blocked: ${READ_ONLY_BLOCKED_TOOLS.join(", ")})`
        : `${stamp()} read-write mode (all tools enabled)`
    );
  }
  if (options.workspaceRoots !== undefined && options.workspaceRoots.length > 0) {
    const roots = options.workspaceRoots.map((root) => sanitizeInline(root)).join(", ");
    write(`${stamp()} workspace ${roots}`);
  }
  if (options.auditLogPath !== undefined) {
    write(`${stamp()} audit log ${sanitizeInline(options.auditLogPath)}`);
  }

  const pending = new Map<string, { tool: string; summary: string }>();
  const offStart = bus.on("tool:start", (event) => {
    pending.set(event.callId, { tool: event.tool, summary: event.summary });
  });
  const offEnd = bus.on("tool:end", (event) => {
    const started = pending.get(event.callId);
    pending.delete(event.callId);
    const icon = event.status === "ok" ? "✓" : "✗";
    const duration = formatDuration(event.durationMs);
    const summary = started?.summary ?? "";
    const target = [started?.tool, summary].filter((part) => part && part.length > 0).join(" ");
    const suffix = target.length > 0 ? ` ${sanitizeInline(target)}` : "";
    const rawReason =
      event.status === "blocked" || event.status === "error"
        ? sanitizeInline(event.resultPreview ?? "")
        : "";
    const reason =
      rawReason.length > 160 ? `${rawReason.slice(0, 157)}...` : rawReason;
    const reasonSuffix = reason.length > 0 ? ` — ${reason}` : "";
    write(
      `${stamp()} ${icon} ${event.status}${suffix}${reasonSuffix} ${duration}`
    );
  });
  const offPaused = bus.on("daemon:paused", (event) => {
    write(`${stamp()} ${event.paused ? "paused" : "resumed"} daemon`);
  });
  return () => {
    offStart();
    offEnd();
    offPaused();
    pending.clear();
  };
}
