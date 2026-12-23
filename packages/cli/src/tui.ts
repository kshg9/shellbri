import {
  ProcessTerminal,
  TuiMainScreen,
  matchesKey,
  replaceControlCharacters,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type TUI,
} from "@earendil-works/pi-tui";
import type {
  DaemonEventBus,
  DaemonPausedEvent,
  ToolEndEvent,
  ToolStartEvent,
  ToolStatus,
  WsStatus,
  WsStatusEvent,
} from "./events.js";

const MIN_ROWS = 6;
const MAX_ENTRIES = 1_000;
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const SPINNER_INTERVAL_MS = 100;
const COMMAND_PREVIEW_LINES = 2;
const DIFF_PREVIEW_LINES = 6;
const EXPAND_MAX_OUTPUT_LINES = 30;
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

export function formatDuration(ms: number): string {
  const value = Math.max(0, ms);
  if (value < 1_000) return `${Math.round(value)}ms`;
  if (value < 60_000) return `${(value / 1_000).toFixed(1)}s`;
  return `${Math.floor(value / 60_000)}m${Math.round((value % 60_000) / 1_000)}s`;
}

function argsJson(args: Record<string, unknown>): string {
  let json: string;
  try {
    json = JSON.stringify(args) ?? "{}";
  } catch {
    json = "{}";
  }
  return json.length > 8_000 ? `${json.slice(0, 8_000)}…` : json;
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

function exitCodeFor(entry: AuditCallEntry): number | undefined {
  const text = entry.output ?? entry.resultPreview ?? "";
  let code: number | undefined;
  for (const match of text.matchAll(/\bexit:\s*(-?\d+)/g)) {
    const parsed = Number.parseInt(match[1] ?? "", 10);
    if (Number.isFinite(parsed)) code = parsed;
  }
  return code;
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

function truncateLines(lines: string[], maxLines: number, color: boolean): string[] {
  if (!Number.isFinite(maxLines) || lines.length <= maxLines) return lines;
  if (maxLines <= 1) return lines.slice(0, Math.max(0, maxLines));
  const keep = maxLines - 1;
  return [
    ...lines.slice(0, keep),
    styleDim(`… ${lines.length - keep} more lines`, color),
  ];
}

function limitedSourceLines(
  source: string[],
  maxLines: number,
  color: boolean,
  isDiff: boolean
): string[] {
  if (maxLines <= 0 || source.length === 0) return [];
  const render = (line: string): string => (isDiff ? colorDiffLine(line, color) : line);
  if (source.length <= maxLines) return source.map(render);
  const keep = Math.max(0, maxLines - 1);
  const out = source.slice(0, keep).map(render);
  out.push(styleDim(`… ${source.length - keep} more lines`, color));
  return out;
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
  const padX = contentWidth > CARD_PAD_X * 2 + 4 ? CARD_PAD_X : 0;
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
  wsStatus: WsStatus = "connecting";
  deviceName = "";
  expandedId: string | null = null;
  pagerOpen = false;

  private selectedId: string | null = null;
  private following = true;
  private pagerCallId: string | null = null;
  private pagerScroll = 0;

  get isFollowing(): boolean {
    return this.following;
  }

  get inspectorOpen(): boolean {
    return this.expandedId !== null;
  }

  applyToolStart(event: ToolStartEvent): void {
    const existing = this.entries.find((entry) => entry.callId === event.callId);
    if (existing) {
      existing.tool = event.tool;
      existing.summary = event.summary;
      existing.args = event.args;
      existing.startedAt = event.startedAt;
      existing.status = "running";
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

  applyToolEnd(event: ToolEndEvent): void {
    const entry = this.entries.find((candidate) => candidate.callId === event.callId);
    if (entry) {
      entry.status = event.status;
      entry.durationMs = event.durationMs;
      entry.endedAt = entry.startedAt + event.durationMs;
      entry.resultPreview = event.resultPreview;
      if (event.diff !== undefined) entry.diff = event.diff;
      if (event.output !== undefined) entry.output = event.output;
    }
    this.reconcile();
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

  /** Expand or collapse the selected card inline. */
  toggleExpand(): void {
    const entry = this.selected();
    if (entry === undefined) return;
    this.expandedId = this.expandedId === entry.callId ? null : entry.callId;
  }

  /** Backwards-compatible alias for the old inspector toggle. */
  toggleInspector(): void {
    this.toggleExpand();
  }

  collapseExpanded(): void {
    this.expandedId = null;
  }

  togglePager(): void {
    if (this.pagerOpen) {
      this.pagerOpen = false;
      this.pagerCallId = null;
      this.pagerScroll = 0;
      return;
    }
    const entry = this.selected();
    if (entry === undefined) return;
    this.pagerOpen = true;
    this.pagerCallId = entry.callId;
    this.pagerScroll = 0;
  }

  scrollPager(delta: number): void {
    if (!this.pagerOpen) return;
    this.pagerScroll = Math.max(0, this.pagerScroll + delta);
  }

  hasRunning(): boolean {
    return this.entries.some((entry) => entry.status === "running");
  }

  renderLines(width: number, options: RenderOptions = {}): string[] {
    const safeWidth = Math.max(1, width);
    const rows = Math.max(MIN_ROWS, options.rows ?? MIN_ROWS);
    const color = options.color ?? true;
    const now = options.now ?? Date.now();

    const pagerEntry =
      this.pagerOpen && this.pagerCallId !== null
        ? this.entries.find((entry) => entry.callId === this.pagerCallId)
        : undefined;
    if (pagerEntry !== undefined) {
      return this.renderPager(pagerEntry, safeWidth, rows, color, now);
    }

    const list = this.filtered();
    const total = this.entries.length;
    const filterRows = this.filterMode ? 1 : 0;
    const contentRows = Math.max(1, rows - 1 - filterRows);
    const streamLines = this.renderStream(
      list,
      this.selected(),
      safeWidth,
      contentRows,
      color,
      now
    );
    const out: string[] = [];
    for (let index = 0; index < contentRows; index++) {
      out.push(streamLines[index] ?? " ".repeat(safeWidth));
    }
    if (this.filterMode) {
      const prompt = `${styleFg(">", 36, color)} ${sanitizeInline(this.filter)}▌`;
      out.push(fitLine(prompt, safeWidth));
    }
    const footer = styleDim(this.footerText(list.length, total), color);
    out.push(fitLine(footer, safeWidth));
    return out;
  }

  private footerText(shown: number, total: number): string {
    const status = this.paused ? "paused" : this.wsStatus;
    const device = sanitizeInline(this.deviceName) || "device";
    return `${shown}/${total} · ${device} · ${status} · [↑↓/jk] nav [enter] expand [/] filter [p] pause [x] kill [q] quit`;
  }

  private renderPager(
    entry: AuditCallEntry,
    width: number,
    rows: number,
    color: boolean,
    now: number
  ): string[] {
    const content = this.buildPagerLines(entry, width, color, now);
    const bodyRows = Math.max(1, rows - 1);
    const maxScroll = Math.max(0, content.length - bodyRows);
    const scroll = Math.max(0, Math.min(maxScroll, this.pagerScroll));
    this.pagerScroll = scroll;
    const out: string[] = [];
    for (let index = 0; index < bodyRows; index++) {
      out.push(fitLine(content[scroll + index] ?? "", width));
    }
    const status = this.paused ? "paused" : this.wsStatus;
    const device = sanitizeInline(this.deviceName) || "device";
    const footer = styleDim(
      `${device} · ${status} · [j/k] scroll [ctrl+d/u] page [esc/z] back`,
      color
    );
    out.push(fitLine(footer, width));
    return out;
  }

  private renderStream(
    list: AuditCallEntry[],
    selectedEntry: AuditCallEntry | undefined,
    width: number,
    contentRows: number,
    color: boolean,
    now: number
  ): string[] {
    if (list.length === 0) {
      const message =
        this.filter.trim().length > 0 ? "(no matching calls)" : "Waiting for tool calls...";
      return [fitLine(styleDim(message, color), width)];
    }

    const contentWidth =
      width <= 1 ? width : Math.max(1, width - 1 - (width - 1 > CARD_PAD_X * 2 + 4 ? CARD_PAD_X * 2 : 0));
    const cache = new Map<number, string[]>();
    const linesFor = (index: number): string[] => {
      let lines = cache.get(index);
      if (lines === undefined) {
        const entry = list[index]!;
        const expanded = entry.callId === this.expandedId;
        const inner = this.buildCardLines(
          entry,
          contentWidth,
          color,
          now,
          expanded,
          expanded ? Math.max(1, contentRows - 2) : Number.POSITIVE_INFINITY
        );
        // Pi-style padded rectangle block: top and bottom breathing room inside the tint.
        lines = ["", ...inner, ""];
        cache.set(index, lines);
      }
      return lines;
    };
    const selectedIndex =
      selectedEntry !== undefined
        ? Math.max(0, list.findIndex((entry) => entry.callId === selectedEntry.callId))
        : list.length - 1;
    const paint = (index: number, out: string[]): void => {
      const entry = list[index]!;
      const selected = selectedEntry !== undefined && entry.callId === selectedEntry.callId;
      for (const line of linesFor(index)) {
        out.push(paintCardLine(line, width, selected, entry.status, color));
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
      const selectedStatus = list[selectedIndex]!.status;
      return selectedLines
        .slice(0, contentRows)
        .map((line) => paintCardLine(line, width, true, selectedStatus, color));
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
      const exit = exitCodeFor(entry);
      if (exit !== undefined) {
        const exitStyled = styleFg(`exit ${exit}`, exit === 0 ? 32 : 31, color);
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
    if (entry.output !== undefined && entry.output.length > 0) {
      return sanitizeLines(entry.output);
    }
    if (entry.resultPreview !== undefined && entry.resultPreview.length > 0) {
      return [sanitizeInline(entry.resultPreview)];
    }
    return [];
  }

  private errorPreviewLine(entry: AuditCallEntry, color: boolean): string | undefined {
    if (entry.status !== "error") return undefined;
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
    if (!expanded) return lines;
    const budget = lineBudget(maxLines);
    const remaining = Math.max(0, budget - lines.length);
    const cap = Math.min(remaining, EXPAND_MAX_OUTPUT_LINES);
    if (cap > 0) {
      const source = this.entryOutputSource(entry);
      if (source.length > 0) {
        lines.push(...limitedSourceLines(source, cap, color, false));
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
        lines.push(...limitedSourceLines(diffLines, DIFF_PREVIEW_LINES, color, true));
      } else {
        const preview = this.errorPreviewLine(entry, color);
        if (preview !== undefined) lines.push(preview);
      }
      return lines;
    }

    const budget = lineBudget(maxLines);
    const remaining = Math.max(0, budget - lines.length);
    const cap = Math.min(remaining, EXPAND_MAX_OUTPUT_LINES);
    if (cap <= 0) return lines;
    if (diffLines.length > 0) {
      lines.push(...limitedSourceLines(diffLines, cap, color, true));
    } else {
      const source = this.entryOutputSource(entry);
      if (source.length > 0) {
        lines.push(...limitedSourceLines(source, cap, color, false));
      } else {
        const preview = this.errorPreviewLine(entry, color);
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
      const preview = this.errorPreviewLine(entry, color);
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
          lines.push(...limitedSourceLines(source, remaining, color, false));
        }
      }
    }
    return lines;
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
    if (entry.diff !== undefined && entry.diff.length > 0) {
      for (const line of sanitizeLines(entry.diff)) {
        lines.push(colorDiffLine(line, color));
      }
    } else {
      lines.push(...this.entryOutputSource(entry));
    }
    return lines;
  }
}

export interface AuditTuiOptions {
  events: DaemonEventBus;
  deviceName?: string;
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

  handleInput(data: string): void {
    const { state } = this.handlers;
    if (matchesKey(data, "ctrl+c")) {
      this.handlers.onQuit();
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

/** Inline main-screen TUI (no alt-screen) mounted by `shellbri daemon` / `connect`. */
export class AuditTui {
  readonly state = new AuditState();
  private readonly tui: TUI;
  private readonly component: AuditComponent;
  private readonly unsubscribers: Array<() => void> = [];
  private spinnerTimer: NodeJS.Timeout | null = null;
  private started = false;
  private stopped = false;

  constructor(private readonly options: AuditTuiOptions) {
    if (options.deviceName !== undefined) this.state.deviceName = options.deviceName;
    const terminal = new ProcessTerminal();
    this.tui = new TuiMainScreen(terminal);
    this.tui.setClearOnShrink(false);
    this.component = new AuditComponent({
      state: this.state,
      rows: () => Math.max(MIN_ROWS, Math.max(1, terminal.rows - 1)),
      color: () => options.color ?? true,
      onChange: () => this.requestRender(),
      onTogglePause: () => options.onTogglePause(),
      onKillCall: (callId) => options.onKillCall(callId),
      onQuit: () => this.quit(),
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
    if (this.started) this.tui.stop();
  }

  private requestRender(): void {
    if (this.stopped) return;
    this.tui.requestRender();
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

/** Clean one-line stdout logger used when the TUI is unavailable or --plain is set. */
export function attachPlainLog(
  bus: DaemonEventBus,
  write: (line: string) => void = (line) => console.log(line)
): () => void {
  const pending = new Map<string, string>();
  const offStart = bus.on("tool:start", (event) => {
    pending.set(event.callId, event.summary);
  });
  const offEnd = bus.on("tool:end", (event) => {
    const summary = pending.get(event.callId) ?? "";
    pending.delete(event.callId);
    const icon = event.status === "ok" ? "✓" : "✗";
    const duration =
      event.status === "blocked" ? "BLOCKED" : formatDuration(event.durationMs);
    const suffix = summary.length > 0 ? ` ${sanitizeInline(summary)}` : "";
    write(`[${formatClock(Date.now())}] ${icon} ${event.status}${suffix} ${duration}`);
  });
  const offPaused = bus.on("daemon:paused", (event) => {
    write(`[${formatClock(Date.now())}] ${event.paused ? "paused" : "resumed"} daemon`);
  });
  return () => {
    offStart();
    offEnd();
    offPaused();
    pending.clear();
  };
}
