import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CURSOR_MARKER,
  renderFakeCursor,
  visibleWidth,
} from "@earendil-works/pi-tui";
import {
  AuditComponent,
  AuditState,
  attachPlainLog,
  formatCallSnapshot,
  formatWorkspaceForFooter,
  resolveEditorCommand,
} from "../src/tui.js";
import { previewTailText } from "../src/tui-spool.js";
import { DaemonEventBus, type ToolStartEvent } from "../src/events.js";

function start(
  callId: string,
  tool: string,
  summary: string,
  startedAt = 1_000,
  args: Record<string, unknown> = {}
): ToolStartEvent {
  return { callId, tool, summary, args, startedAt };
}

function device(): {
  status: "online";
  device: { id: string; name: string; origin: string; platform: string };
} {
  return {
    status: "online",
    device: { id: "d1", name: "laptop", origin: "http://localhost:8787", platform: "linux-x64" },
  };
}

function makeComponent(state: AuditState, rows = 20, color = false): AuditComponent {
  return new AuditComponent({
    state,
    rows: () => rows,
    color: () => color,
    onChange: () => {},
    onTogglePause: () => {},
    onKillCall: () => {},
    onQuit: () => {},
  });
}

function render(state: AuditState, width: number, rows = 20, color = false, now = 1_000): string[] {
  return state.renderLines(width, { rows, color, now });
}

describe("AuditState selection and auto-tail", () => {
  it("tails new calls and freezes when moving up until the bottom is reached again", () => {
    const state = new AuditState();
    state.applyToolStart(start("1", "exec", "echo one"));
    state.applyToolStart(start("2", "read", "a.txt"));
    expect(state.selected()?.callId).toBe("2");
    expect(state.isFollowing).toBe(true);

    state.moveSelection(-1);
    expect(state.selected()?.callId).toBe("1");
    expect(state.isFollowing).toBe(false);

    state.applyToolStart(start("3", "ls", "src"));
    expect(state.selected()?.callId).toBe("1");
    expect(state.filtered().map((entry) => entry.callId)).toEqual(["1", "2", "3"]);

    state.moveSelection(1);
    expect(state.selected()?.callId).toBe("2");
    expect(state.isFollowing).toBe(false);
    state.moveSelection(1);
    expect(state.selected()?.callId).toBe("3");
    expect(state.isFollowing).toBe(true);

    state.applyToolStart(start("4", "grep", "needle"));
    expect(state.selected()?.callId).toBe("4");
  });

  it("updates rows on tool end and expands the selected card inline", () => {
    const state = new AuditState();
    state.applyToolStart(start("1", "exec", "echo hi"));
    expect(state.hasRunning()).toBe(true);
    state.applyToolEnd({
      callId: "1",
      status: "ok",
      durationMs: 15,
      resultPreview: "exit: 0",
      output: "exit: 0\nhi",
    });
    expect(state.hasRunning()).toBe(false);
    expect(state.selected()).toMatchObject({
      status: "ok",
      durationMs: 15,
      output: "exit: 0\nhi",
    });
    expect(state.expandedId).toBeNull();
    state.toggleExpand();
    expect(state.expandedId).toBe("1");
    state.toggleExpand();
    expect(state.expandedId).toBeNull();
  });
});

describe("AuditState filtering", () => {
  it("filters by tool, path, command, and status terms", () => {
    const state = new AuditState();
    state.applyToolStart(start("1", "exec", "echo hello", 1));
    state.applyToolEnd({ callId: "1", status: "ok", durationMs: 1, resultPreview: "ok" });
    state.applyToolStart(start("2", "read", "src/app.ts", 2));
    state.applyToolEnd({
      callId: "2",
      status: "blocked",
      durationMs: 1,
      resultPreview: "Path is blocked by local policy",
    });
    state.applyToolStart(start("3", "write", "notes.txt", 3));
    state.applyToolEnd({ callId: "3", status: "error", durationMs: 1, resultPreview: "boom" });

    state.setFilter("exec");
    expect(state.filtered().map((entry) => entry.tool)).toEqual(["exec"]);
    state.setFilter("src/app");
    expect(state.filtered().map((entry) => entry.callId)).toEqual(["2"]);
    state.setFilter("hello");
    expect(state.filtered().map((entry) => entry.callId)).toEqual(["1"]);
    state.setFilter("blocked");
    expect(state.filtered().map((entry) => entry.callId)).toEqual(["2"]);
    state.setFilter("error");
    expect(state.filtered().map((entry) => entry.callId)).toEqual(["3"]);
    state.setFilter("exec error");
    expect(state.filtered()).toHaveLength(0);
    expect(state.selected()).toBeUndefined();
  });

  it("supports filter input mode, backspace, Esc clear, and Enter keep", () => {
    const state = new AuditState();
    state.applyToolStart(start("1", "exec", "echo hello"));
    state.applyToolStart(start("2", "read", "README.md"));

    state.enterFilter();
    expect(state.filterMode).toBe(true);
    state.appendFilter("RE");
    expect(state.filter).toBe("RE");
    expect(state.filtered().map((entry) => entry.callId)).toEqual(["2"]);
    state.backspaceFilter();
    expect(state.filter).toBe("R");
    state.exitFilter(true);
    expect(state.filterMode).toBe(false);
    expect(state.filter).toBe("");
    expect(state.filtered()).toHaveLength(2);

    state.enterFilter();
    state.appendFilter("exec");
    state.exitFilter(false);
    expect(state.filterMode).toBe(false);
    expect(state.filter).toBe("exec");
    expect(state.filtered().map((entry) => entry.callId)).toEqual(["1"]);
  });
});

describe("AuditState Pi-style card rendering", () => {
  it("renders compact cards, card spacing, footer status, and keeps every line within width", () => {
    const state = new AuditState();
    state.applyWsStatus(device());
    state.applyToolStart(start("1", "exec", "echo hello", 1_000, { command: "echo hello" }));
    state.applyToolEnd({
      callId: "1",
      status: "ok",
      durationMs: 12,
      resultPreview: "hello exit: 0",
      output: "hello\nexit: 0\n",
      exitCode: 0,
      exitLabel: "exit 0",
    });
    state.applyToolStart(start("2", "read", "/etc/passwd", 2_000, { path: "/etc/passwd" }));
    state.applyToolEnd({
      callId: "2",
      status: "blocked",
      durationMs: 1,
      resultPreview: "Path is blocked by local policy",
    });

    const lines = render(state, 140, 15, false, 2_100);
    expect(lines).toHaveLength(15);
    const execLine = lines.find((line) => line.includes("echo hello"));
    expect(execLine).toBeDefined();
    expect(execLine).toContain("✓");
    expect(execLine).toContain("$ echo hello");
    expect(execLine).toContain("exit 0");
    expect(execLine).toContain("12ms");
    expect(execLine!.trimEnd().endsWith("12ms")).toBe(true);

    const blockedLine = lines.find((line) => line.includes("/etc/passwd"));
    expect(blockedLine).toBeDefined();
    expect(blockedLine).toContain("✗");
    expect(blockedLine).toContain("read");
    expect(blockedLine).toContain("BLOCKED");
    expect(blockedLine!.trimEnd().endsWith("BLOCKED")).toBe(true);

    // Subtle spacing between padded rectangle cards (bottom pad + blank gap + top pad).
    const execIndex = lines.indexOf(execLine!);
    const blockedIndex = lines.indexOf(blockedLine!);
    expect(blockedIndex - execIndex).toBeGreaterThanOrEqual(4);
    expect(lines.slice(execIndex + 1, blockedIndex).every((line) => line.replace(/▎/g, "").trim() === "")).toBe(true);

    expect(lines[lines.length - 3]).toBe("─".repeat(140));
    const footerStatus = lines[lines.length - 2]!;
    const footerHints = lines[lines.length - 1]!;
    expect(footerStatus).toContain("2/2 · 1 err · laptop · online");
    expect(footerStatus.trimEnd().endsWith("laptop · online")).toBe(true);
    expect(footerHints).toBe(
      "[jk] nav  [enter] expand  [ctrl+o] all  [ctrl+g] edit  [/] filter  [p] pause  [x] kill  [q] quit"
    );

    for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(140);
    const narrow = render(state, 20, 12, false, 2_100);
    expect(narrow).toHaveLength(12);
    for (const line of narrow) expect(visibleWidth(line)).toBeLessThanOrEqual(20);
  });

  it("uses full terminal height without a 15-row cap", () => {
    const state = new AuditState();
    state.applyToolStart(start("1", "read", "README.md"));
    const lines = render(state, 80, 40, false);
    expect(lines).toHaveLength(40);
  });

  it("pins the right-aligned duration badge before truncating a long summary", () => {
    const state = new AuditState();
    state.applyToolStart(start("1", "read", "a".repeat(120)));
    state.applyToolEnd({ callId: "1", status: "ok", durationMs: 220, resultPreview: "ok" });
    const lines = render(state, 40, 8, false);
    const row = lines.find((line) => line.includes("read"))!;
    expect(row).toBeDefined();
    expect(row).toContain("…");
    expect(row.trimEnd().endsWith("220ms")).toBe(true);
    expect(row).not.toContain("220…");
    expect(visibleWidth(row)).toBeLessThanOrEqual(40);
  });

  it("prepends the prompt before wrapping exec commands so no characters are dropped", () => {
    const state = new AuditState();
    const command = 'echo "ABCDEFGHIJKLMNOPQRSTUVWXYZ"';
    state.applyToolStart(start("1", "exec", command, 1_000, { command }));
    state.applyToolEnd({ callId: "1", status: "ok", durationMs: 12, resultPreview: "ok" });
    const lines = render(state, 42, 10, false);
    const joined = lines.join("\n");
    // The command wraps across two preview lines; prepending the prompt before
    // wrapping keeps the full quoted token (the old prompt-after-wrap bug
    // truncated the tail of the first wrapped line).
    expect(joined).toContain("$ echo");
    expect(joined).toContain('"ABCDEFGHIJKLMNOPQRSTUVWXYZ"');
    expect(joined).toContain("12ms");
    for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(42);
  });

  it("animates a spinner with a live elapsed timer while exec is running", () => {
    const state = new AuditState();
    state.applyToolStart(start("1", "exec", "sleep 5", 1_000, { command: "sleep 5" }));
    const lines = render(state, 60, 8, false, 2_500);
    const row = lines.find((line) => line.includes("sleep 5"))!;
    expect(row).toBeDefined();
    expect(row).toContain("⠴");
    expect(row.trimEnd().endsWith("1.5s")).toBe(true);
  });

  it("shows a one-line dimmed preview below a failed exec card", () => {
    const state = new AuditState();
    state.applyToolStart(start("1", "exec", "bad", 1_000, { command: "bad" }));
    state.applyToolEnd({
      callId: "1",
      status: "error",
      durationMs: 8,
      resultPreview: "command failed",
      output: "stderr text\nexit: 1\n",
      exitCode: 1,
      exitLabel: "exit 1",
    });
    const plain = render(state, 60, 10, false);
    const rowIndex = plain.findIndex((line) => line.includes("$ bad"));
    expect(rowIndex).toBeGreaterThanOrEqual(0);
    expect(plain[rowIndex]).toContain("exit 1");
    expect(plain[rowIndex]!.trimEnd().endsWith("8ms")).toBe(true);
    expect(plain[rowIndex + 1]).toContain("command failed");

    const colored = render(state, 60, 10, true);
    expect(colored.join("\n")).toContain("\x1b[2m  command failed\x1b[22m");
  });

  it("renders edit/write cards with diff stats and a colored, collapsed diff preview", () => {
    const state = new AuditState();
    const diff = [
      "--- src/app.ts",
      "+++ src/app.ts",
      "@@ -1,8 +1,8 @@",
      "-old0",
      "+new0",
      "-old1",
      "+new1",
      "-old2",
      "+new2",
      "-old3",
      "+new3",
      "",
    ].join("\n");
    state.applyToolStart(start("1", "edit", "src/app.ts", 1_000, { path: "src/app.ts" }));
    state.applyToolEnd({
      callId: "1",
      status: "ok",
      durationMs: 8,
      resultPreview: "Applied 4 edit(s)",
      diff,
    });

    const plain = render(state, 80, 20, false);
    const header = plain.find((line) => line.includes("src/app.ts"))!;
    expect(header).toBeDefined();
    expect(header).toContain("edit");
    expect(header).toContain("+4 / -4");
    expect(header.trimEnd().endsWith("8ms")).toBe(true);

    // Expanded-in-collapsed form: at most 6 diff lines including the hint.
    expect(plain.some((line) => line.includes("new0"))).toBe(true);
    expect(plain.some((line) => line.includes("old1"))).toBe(false);
    expect(plain.some((line) => line.includes("… 6 more lines"))).toBe(true);

    const colored = render(state, 80, 20, true);
    const joined = colored.join("\n");
    expect(joined).toContain("\x1b[32m+new0\x1b[39m");
    expect(joined).toContain("\x1b[31m-old0\x1b[39m");
    expect(joined).toContain("\x1b[36m@@ -1,8 +1,8 @@\x1b[39m");
  });

  it("uses an amber BLOCKED badge and shows the denied path/command", () => {
    const state = new AuditState();
    state.applyToolStart(start("1", "exec", "rm -rf /", 1_000, { command: "rm -rf /" }));
    state.applyToolEnd({
      callId: "1",
      status: "blocked",
      durationMs: 1,
      resultPreview: "Blocked by local policy",
    });
    const plain = render(state, 60, 8, false);
    const row = plain.find((line) => line.includes("rm -rf /"))!;
    expect(row).toBeDefined();
    expect(row).toContain("BLOCKED");
    expect(row.trimEnd().endsWith("BLOCKED")).toBe(true);

    expect(plain.join("\n")).toContain("Blocked by local policy");

    const colored = render(state, 60, 8, true).join("\n");
    expect(colored).toContain("\x1b[33mBLOCKED\x1b[39m");
  });

  it("highlights the selected card with a cyan gutter and tint, never inverse video", () => {
    const state = new AuditState();
    state.applyToolStart(start("1", "exec", "echo hello", 1_000, { command: "echo hello" }));
    state.applyToolEnd({ callId: "1", status: "ok", durationMs: 4, resultPreview: "ok" });
    state.applyToolStart(start("2", "read", "README.md", 2_000));
    state.applyToolEnd({ callId: "2", status: "ok", durationMs: 4, resultPreview: "ok" });

    const lines = render(state, 60, 10, true);
    const unselected = lines.find((line) => line.includes("echo hello"))!;
    const selected = lines.find((line) => line.includes("README.md"))!;
    expect(unselected).toContain("\x1b[48;2;36;52;46m");
    expect(unselected).not.toContain("▎");
    expect(selected).toContain("▎");
    expect(selected).toContain("\x1b[48;2;42;48;72m");
    expect(selected).not.toContain("\x1b[7m");
  });

  it("renders the live filter prompt and paused status", () => {
    const state = new AuditState();
    state.applyWsStatus(device());
    state.applyToolStart(start("1", "exec", "echo hello"));
    state.applyPaused({ paused: true });
    state.enterFilter();
    state.appendFilter("ex");
    const lines = render(state, 80, 12, false);
    expect(lines).toHaveLength(12);
    expect(lines[lines.length - 3]).toBe("─".repeat(80));
    const promptLine = lines[lines.length - 2]!;
    expect(promptLine.startsWith(`> ex${CURSOR_MARKER}${renderFakeCursor(" ")}`)).toBe(true);
    expect(promptLine.trimEnd().endsWith("1/1 matches")).toBe(true);
    expect(promptLine).not.toContain("▌");
    expect(lines[lines.length - 1]).toContain("paused");
    expect(lines[lines.length - 1]).toContain("1/1");
  });
});

describe("AuditState expansion and pager", () => {
  it("expands the selected card inline with full command and tail output lines, then collapses", () => {
    const state = new AuditState();
    const command = "echo 1\necho 2\necho 3\necho 4";
    const output = Array.from({ length: 40 }, (_, index) => `out ${index}`).join("\n");
    state.applyToolStart(start("1", "exec", command, 1_000, { command }));
    state.applyToolEnd({ callId: "1", status: "ok", durationMs: 5, resultPreview: "ok", output });
    const component = makeComponent(state, 20);

    const compact = [...component.render(60)];
    expect(compact.some((line) => line.includes("echo 1"))).toBe(true);
    expect(compact.some((line) => line.includes("echo 2"))).toBe(true);
    expect(compact.some((line) => line.includes("echo 4"))).toBe(false);
    expect(compact.some((line) => line.includes("out 0"))).toBe(false);

    component.handleInput("\r");
    expect(state.expandedId).toBe("1");
    const expanded = [...component.render(60)];
    // Full command lines are visible.
    expect(expanded.some((line) => line.includes("echo 3"))).toBe(true);
    expect(expanded.some((line) => line.includes("echo 4"))).toBe(true);
    // Output is capped to fit the screen and shows the latest/lower lines.
    expect(expanded.some((line) => line.includes("out 30"))).toBe(true);
    expect(expanded.some((line) => line.includes("out 39"))).toBe(true);
    expect(expanded.some((line) => line.includes("out 29"))).toBe(false);
    expect(expanded.some((line) => line.includes("… 30 earlier lines (z pager)"))).toBe(true);
    for (const line of expanded) expect(visibleWidth(line)).toBeLessThanOrEqual(60);

    component.handleInput("\r");
    expect(state.expandedId).toBeNull();
    const collapsed = [...component.render(60)];
    expect(collapsed.some((line) => line.includes("echo 4"))).toBe(false);
    expect(collapsed.some((line) => line.includes("out 39"))).toBe(false);
  });

  it("auto-collapses the expanded card when j/k or arrows move selection in compact mode", () => {
    const state = new AuditState();
    state.applyToolStart(start("1", "exec", "echo one", 1_000, { command: "echo one" }));
    state.applyToolEnd({ callId: "1", status: "ok", durationMs: 4, resultPreview: "ok" });
    state.applyToolStart(start("2", "read", "README.md", 2_000));
    state.applyToolEnd({ callId: "2", status: "ok", durationMs: 4, resultPreview: "ok" });
    const component = makeComponent(state, 20);

    component.handleInput("k");
    expect(state.selected()?.callId).toBe("1");
    component.handleInput("\r");
    expect(state.expandedId).toBe("1");

    component.handleInput("j");
    expect(state.selected()?.callId).toBe("2");
    expect(state.expandedId).toBeNull();
    component.handleInput("k");
    expect(state.selected()?.callId).toBe("1");

    state.toggleExpand();
    expect(state.expandedId).toBe("1");
    state.moveSelection(1);
    expect(state.expandedId).toBeNull();
    state.moveSelection(-1);
    state.toggleExpand();
    state.moveSelection(-1);
    expect(state.expandedId).toBeNull();
  });

  it("toggles expandAll with ctrl+o and keeps cards expanded across j/k", () => {
    const state = new AuditState();
    state.applyToolStart(start("1", "read", "one.txt", 1_000, { path: "one.txt" }));
    state.applyToolEnd({
      callId: "1",
      status: "ok",
      durationMs: 4,
      resultPreview: "ok",
      output: Array.from({ length: 20 }, (_, i) => `one-${i}`).join("\n"),
    });
    state.applyToolStart(start("2", "read", "two.txt", 2_000, { path: "two.txt" }));
    state.applyToolEnd({
      callId: "2",
      status: "ok",
      durationMs: 4,
      resultPreview: "ok",
      output: Array.from({ length: 20 }, (_, i) => `two-${i}`).join("\n"),
    });
    state.applyToolStart(start("3", "read", "three.txt", 3_000, { path: "three.txt" }));
    state.applyToolEnd({
      callId: "3",
      status: "ok",
      durationMs: 4,
      resultPreview: "ok",
      output: Array.from({ length: 20 }, (_, i) => `three-${i}`).join("\n"),
    });
    const component = makeComponent(state, 40);

    component.handleInput("\x0f");
    expect(state.expandAll).toBe(true);
    const expanded = [...component.render(80)];
    expect(expanded.some((line) => line.includes("one-0"))).toBe(true);
    expect(expanded.some((line) => line.includes("two-0"))).toBe(true);
    expect(expanded.some((line) => line.includes("three-0"))).toBe(true);
    expect(expanded.slice(-2).join("\n")).toContain("expanded");

    component.handleInput("k");
    expect(state.expandAll).toBe(true);
    const afterMove = [...component.render(80)];
    expect(afterMove.some((line) => line.includes("one-0"))).toBe(true);
    expect(afterMove.some((line) => line.includes("two-0"))).toBe(true);
    expect(afterMove.some((line) => line.includes("three-0"))).toBe(true);
    for (const line of afterMove) expect(visibleWidth(line)).toBeLessThanOrEqual(80);

    state.toggleExpand();
    expect(state.expandedId).not.toBeNull();
    component.handleInput("\x0f");
    expect(state.expandAll).toBe(false);
    expect(state.expandedId).toBeNull();
    const compact = [...component.render(80)];
    expect(compact.some((line) => line.includes("one-0"))).toBe(false);
    expect(compact.slice(-2).join("\n")).not.toContain("expanded");
  });

  it("shows key non-command args only in expanded cards", () => {
    const state = new AuditState();
    state.applyToolStart(
      start("1", "read", "src/app.ts", 1_000, {
        path: "src/app.ts",
        offset: 40,
        limit: 20,
      }),
    );
    state.applyToolEnd({ callId: "1", status: "ok", durationMs: 3, resultPreview: "ok" });
    const component = makeComponent(state, 20);
    const collapsed = [...component.render(80)].join("\n");
    expect(collapsed).not.toContain("offset=40");

    component.handleInput("\r");
    const expanded = [...component.render(80)].join("\n");
    expect(expanded).toContain("offset=40 · limit=20");
  });

  it("shows a footer error counter for error and blocked calls", () => {
    const state = new AuditState();
    state.applyWsStatus(device());
    state.applyToolStart(start("1", "read", "a.txt", 1_000));
    state.applyToolEnd({ callId: "1", status: "ok", durationMs: 1, resultPreview: "ok" });
    state.applyToolStart(start("2", "read", "b.txt", 2_000));
    state.applyToolEnd({ callId: "2", status: "error", durationMs: 1, resultPreview: "boom" });
    state.applyToolStart(start("3", "exec", "rm", 3_000, { command: "rm" }));
    state.applyToolEnd({ callId: "3", status: "blocked", durationMs: 1, resultPreview: "blocked" });

    const lines = render(state, 80, 12, false);
    const footer = lines.slice(-2).join("\n");
    expect(footer).toContain("3/3 · 2 err");
    expect(footer).toContain(
      "jk nav · ⏎ expand · ^o all · ^g edit · / filter · p pause · x kill · q quit"
    );
    expect(footer).not.toContain("…");
  });

  it("shows a Pi-style ~ workspace hint in the footer", () => {
    expect(formatWorkspaceForFooter(["/home/alice/Projects/mcp"], "/home/alice")).toBe(
      "~/Projects/mcp"
    );
    expect(formatWorkspaceForFooter(["/home/alice"], "/home/alice")).toBe("~");
    expect(
      formatWorkspaceForFooter(["/home/alice/a", "/home/alice/b"], "/home/alice")
    ).toBe("~/a (+1)");
    expect(formatWorkspaceForFooter(["/tmp/work"], "/home/alice")).toBe("/tmp/work");

    const state = new AuditState();
    state.applyWsStatus(device());
    state.workspaceRoots = [path.join(os.homedir(), "Projects", "pers", "mcp")];
    const lines = render(state, 90, 12, false);
    const footer = lines.slice(-2).join("\n");
    expect(footer).toContain(`~${path.sep}Projects${path.sep}pers${path.sep}mcp`);
  });

  it("renders cleanly at narrow and short dimensions with the footer pinned last", () => {
    const state = new AuditState();
    state.applyWsStatus(device());
    const longOutput = Array.from({ length: 80 }, (_, i) => `line-${i}-${"x".repeat(30)}`).join("\n");
    state.applyToolStart(start("1", "read", "a-very-long-file-name.ts", 1_000));
    state.applyToolEnd({ callId: "1", status: "ok", durationMs: 5, resultPreview: "ok", output: longOutput });
    state.applyToolStart(start("2", "grep", "needle", 2_000, { pattern: "needle" }));
    state.applyToolEnd({ callId: "2", status: "ok", durationMs: 5, resultPreview: "ok" });

    const small = render(state, 50, 12, false);
    expect(small).toHaveLength(12);
    for (const line of small) expect(visibleWidth(line)).toBeLessThanOrEqual(50);
    expect(small.slice(-2).join("\n")).toContain("2/2");

    state.toggleExpandAll();
    const expandedSmall = render(state, 50, 12, false);
    expect(expandedSmall).toHaveLength(12);
    for (const line of expandedSmall) expect(visibleWidth(line)).toBeLessThanOrEqual(50);
    expect(expandedSmall.slice(-2).join("\n")).toContain("expanded");

    const shorter = render(state, 30, 4, false);
    expect(shorter).toHaveLength(4);
    for (const line of shorter) expect(visibleWidth(line)).toBeLessThanOrEqual(30);
    expect(shorter[shorter.length - 1]).toContain("2/2");

    state.toggleExpandAll();
    state.enterFilter();
    const filteredShort = render(state, 30, 4, false);
    expect(filteredShort).toHaveLength(4);
    expect(filteredShort[filteredShort.length - 2]).toContain(CURSOR_MARKER);
    for (const line of filteredShort) expect(visibleWidth(line)).toBeLessThanOrEqual(30);
    expect(filteredShort[filteredShort.length - 1]).toContain("2/2");
  });

  it("opens a read-only pager with z, scrolls it without moving selection, and closes with Esc", () => {
    const state = new AuditState();
    const output = Array.from({ length: 40 }, (_, index) => `out ${index}`).join("\n");
    state.applyToolStart(start("1", "exec", "echo many", 1_000, { command: "echo many" }));
    state.applyToolEnd({ callId: "1", status: "ok", durationMs: 6, resultPreview: "ok", output });
    const component = makeComponent(state, 20);

    component.handleInput("z");
    expect(state.pagerOpen).toBe(true);
    // Command pagers open at the tail and show the latest output lines.
    const first = [...component.render(80)];
    expect(first[0]).toContain("out 23");
    expect(first[first.length - 2]).toContain("pager · L26-42/42");
    expect(first[first.length - 1]).toBe("jk scroll · ^d/^u page · ^g edit · esc back");
    expect(first[first.length - 3]).toBe("─".repeat(80));
    expect(first.some((line) => line.includes("out 23"))).toBe(true);
    expect(first.some((line) => line.includes("out 39"))).toBe(true);
    expect(first.some((line) => line.includes("out 22"))).toBe(false);

    // Scrolling up holds position (stops following) without moving selection.
    component.handleInput("k");
    expect(state.selected()?.callId).toBe("1");
    const scrolled = [...component.render(80)];
    expect(scrolled).not.toEqual(first);
    expect(scrolled.join("\n")).toContain("out 22");

    state.scrollPager(1_000);
    const bottom = [...component.render(80)];
    expect(bottom).toEqual(first);
    expect(bottom[bottom.length - 2]).toContain("pager · L26-42/42");

    component.handleInput("\x1b");
    expect(state.pagerOpen).toBe(false);
  });

  it("shows live tail lines in cards and the pager, then switches to the finished spool", () => {
    const state = new AuditState();
    state.applyToolStart(start("live", "exec", "node live.js", 1_000, { command: "node live.js" }));
    const liveChunk = Array.from({ length: 20 }, (_, index) => `out ${40 + index}`).join("\n");
    state.applyToolOutput({ callId: "live", output: liveChunk, totalLines: 60 });

    state.toggleExpand();
    const expanded = render(state, 80, 30, false, 1_100).join("\n");
    expect(expanded).toContain("out 40");
    expect(expanded).toContain("out 59");
    expect(expanded).not.toContain("out 39");
    expect(expanded).toContain("… 40 earlier lines (z pager)");
    state.toggleExpand();

    state.togglePager();
    const livePager = [...makeComponent(state, 30).render(80)];
    expect(livePager.join("\n")).toContain("… 40 earlier lines (live tail)");
    expect(livePager.join("\n")).toContain("out 59");
    expect(livePager.join("\n")).not.toContain("out 39");
    expect(livePager[livePager.length - 2]).toContain("pager · L1-23/23");

    state.applyToolOutput({
      callId: "live",
      output: Array.from({ length: 20 }, (_, index) => `out ${41 + index}`).join("\n"),
      totalLines: 61,
    });
    const followed = [...makeComponent(state, 30).render(80)];
    expect(followed.join("\n")).toContain("out 60");
    expect(followed.join("\n")).not.toContain("out 40");

    const fullOutput = Array.from({ length: 2500 }, (_, index) => `line ${index}`).join("\n");
    state.applyToolEnd({
      callId: "live",
      status: "ok",
      durationMs: 50,
      resultPreview: "ok",
      output: fullOutput,
      exitCode: 0,
      exitLabel: "exit 0",
    });
    const entry = state.entries[0]!;
    expect(entry.outputSpool).toBeDefined();
    const finished = [...makeComponent(state, 20).render(80)];
    expect(finished.join("\n")).toContain("line 2499");
    expect(finished.join("\n")).not.toContain("live tail");
    expect(finished[finished.length - 2]).toContain("/2502");

    // Finished spool content is cached in AuditState until invalidated.
    fs.writeFileSync(entry.outputSpool!.path, "changed-tail\n");
    const cached = [...makeComponent(state, 20).render(80)].join("\n");
    expect(cached).toContain("line 2499");
    expect(cached).not.toContain("changed-tail");

    // A new tool:end for the same call invalidates the cache and re-spools.
    const newOutput = `${"new line\n".repeat(2500)}new-tail\n`;
    state.applyToolEnd({
      callId: "live",
      status: "ok",
      durationMs: 60,
      resultPreview: "ok",
      output: newOutput,
      exitCode: 0,
      exitLabel: "exit 0",
    });
    const refreshed = [...makeComponent(state, 20).render(80)].join("\n");
    expect(refreshed).toContain("new-tail");
    expect(refreshed).not.toContain("line 2499");

    // Re-registering the same call id clears the cache and returns to live mode.
    state.applyToolStart(start("live", "exec", "node again.js", 2_000, { command: "node again.js" }));
    state.applyToolOutput({ callId: "live", output: "fresh-live", totalLines: 1 });
    const restarted = [...makeComponent(state, 20).render(80)].join("\n");
    expect(restarted).toContain("fresh-live");
    expect(restarted).not.toContain("new-tail");

    state.togglePager();
    state.cleanupSpool();
  });

  it("opens non-command pagers at the top and command pagers at the tail, following while at bottom", () => {
    const state = new AuditState();
    state.applyToolStart(start("read-1", "read", "file.txt", 1_000, { path: "file.txt" }));
    state.applyToolEnd({
      callId: "read-1",
      status: "ok",
      durationMs: 3,
      resultPreview: "ok",
      output: Array.from({ length: 40 }, (_, index) => `r${index}`).join("\n"),
    });
    state.togglePager();
    const readPager = render(state, 80, 20, false, 1_100);
    expect(readPager.join("\n")).toContain("r0");
    expect(readPager.join("\n")).not.toContain("r39");
    expect(readPager[readPager.length - 2]).toContain("pager · L1-17/41");
    state.togglePager();

    state.applyToolStart(start("cmd-1", "exec", "tail", 2_000, { command: "tail" }));
    state.applyToolOutput({
      callId: "cmd-1",
      output: Array.from({ length: 20 }, (_, index) => `out ${40 + index}`).join("\n"),
      totalLines: 60,
    });
    state.togglePager();
    const bottom = render(state, 80, 20, false, 2_100);
    expect(bottom.join("\n")).toContain("out 44");
    expect(bottom.join("\n")).toContain("out 59");
    expect(bottom[bottom.length - 2]).toContain("pager · L7-23/23");

    // Scrolling up stops following; live updates keep the held position.
    state.scrollPager(-5);
    const held = render(state, 80, 20, false, 2_200);
    expect(held.join("\n")).toContain("out 40");
    expect(held.join("\n")).not.toContain("out 59");
    state.applyToolOutput({
      callId: "cmd-1",
      output: Array.from({ length: 20 }, (_, index) => `out ${41 + index}`).join("\n"),
      totalLines: 61,
    });
    const stillHeld = render(state, 80, 20, false, 2_300);
    expect(stillHeld.join("\n")).toContain("out 41");
    expect(stillHeld.join("\n")).not.toContain("out 60");

    // Returning to the bottom resumes follow mode.
    state.scrollPager(1_000);
    const resumed = render(state, 80, 20, false, 2_400);
    expect(resumed.join("\n")).toContain("out 60");
    expect(resumed[resumed.length - 2]).toContain("pager · L7-23/23");
    state.applyToolOutput({
      callId: "cmd-1",
      output: Array.from({ length: 20 }, (_, index) => `out ${42 + index}`).join("\n"),
      totalLines: 62,
    });
    const followed = render(state, 80, 20, false, 2_500);
    expect(followed.join("\n")).toContain("out 61");
    state.togglePager();
  });

  it("invokes the editor handler on ctrl+g without triggering it while filtering", () => {
    const state = new AuditState();
    state.applyToolStart(start("1", "read", "README.md", 1_000, { path: "README.md" }));
    state.applyToolEnd({ callId: "1", status: "ok", durationMs: 4, resultPreview: "ok" });
    let opened = 0;
    const component = new AuditComponent({
      state,
      rows: () => 20,
      color: () => false,
      onChange: () => {},
      onTogglePause: () => {},
      onKillCall: () => {},
      onQuit: () => {},
      onOpenEditor: () => {
        opened++;
      },
    });
    component.handleInput("\x07");
    expect(opened).toBe(1);
    state.enterFilter();
    component.handleInput("\x07");
    expect(opened).toBe(1);
  });
});

describe("AuditState responsive footer and layout", () => {
  it("renders the fullscreen 160x36 footer with two rows, wide keybar, and pinned counters", () => {
    const state = new AuditState();
    state.applyWsStatus(device());
    state.workspaceRoots = [path.join(os.homedir(), "Projects", "pers", "mcp")];
    for (let index = 0; index < 12; index++) {
      state.applyToolStart(start(String(index + 1), "read", `file-${index}.txt`, 1_000 + index));
      const status: "ok" | "error" | "blocked" =
        index === 10 ? "error" : index === 11 ? "blocked" : "ok";
      state.applyToolEnd({
        callId: String(index + 1),
        status,
        durationMs: 1,
        resultPreview: status === "ok" ? "ok" : "boom",
      });
    }
    state.toggleExpandAll();

    const lines = render(state, 160, 36, false);
    expect(lines).toHaveLength(36);
    expect(lines[33]).toBe("─".repeat(160));
    expect(lines[34]!.startsWith(`~${path.sep}Projects${path.sep}pers${path.sep}mcp`)).toBe(true);
    expect(lines[34]).toContain("12/12 · 2 err · expanded · laptop · online");
    expect(lines[34]!.trimEnd().endsWith("laptop · online")).toBe(true);
    expect(lines[35]).toBe(
      "[jk] nav  [enter] expand  [ctrl+o] all  [ctrl+g] edit  [/] filter  [p] pause  [x] kill  [q] quit"
    );
    for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(160);
  });

  it("colors footer status, errors, and expanded marker when color is enabled", () => {
    const state = new AuditState();
    state.applyWsStatus(device());
    state.applyToolStart(start("1", "read", "a.txt", 1_000));
    state.applyToolEnd({ callId: "1", status: "ok", durationMs: 1, resultPreview: "ok" });
    state.applyToolStart(start("2", "read", "b.txt", 2_000));
    state.applyToolEnd({ callId: "2", status: "error", durationMs: 1, resultPreview: "boom" });
    state.applyToolStart(start("3", "read", "c.txt", 3_000));
    state.applyToolEnd({ callId: "3", status: "blocked", durationMs: 1, resultPreview: "no" });
    state.toggleExpandAll();

    const online = render(state, 160, 20, true).join("\n");
    expect(online).toContain("\x1b[32monline\x1b[39m");
    expect(online).toContain("\x1b[31m2 err\x1b[39m");
    expect(online).toContain("\x1b[36mexpanded\x1b[39m");

    state.wsStatus = "reconnecting";
    const reconnecting = render(state, 160, 20, true).join("\n");
    expect(reconnecting).toContain("\x1b[33mreconnecting\x1b[39m");

    state.wsStatus = "offline";
    const offline = render(state, 160, 20, true).join("\n");
    expect(offline).toContain("\x1b[31moffline\x1b[39m");

    state.wsStatus = "online";
    state.applyPaused({ paused: true });
    const paused = render(state, 160, 20, true).join("\n");
    expect(paused).toContain("\x1b[33mpaused\x1b[39m");
  });

  it("renders a read-only badge in the footer status row", () => {
    const state = new AuditState({ readOnly: true });
    state.applyWsStatus(device());
    const lines = render(state, 120, 12, false, 1_100);
    const footer = lines[lines.length - 2]!;
    expect(footer).toContain("read-only");
    expect(footer).toContain("laptop · online");
    expect(footer.trimEnd().endsWith("laptop · online")).toBe(true);

    const colored = render(state, 120, 12, true, 1_100).join("\n");
    expect(colored).toContain("\x1b[36mread-only\x1b[39m");
    expect(render(new AuditState(), 120, 12, false, 1_100).join("\n")).not.toContain(
      "read-only"
    );

    // The mode chip survives narrow footers even alongside the error counter.
    state.applyToolStart(start("1", "read", "a.txt", 1_000));
    state.applyToolEnd({ callId: "1", status: "error", durationMs: 1, resultPreview: "boom" });
    const narrow = render(state, 40, 10, false, 1_100);
    const narrowFooter = narrow[narrow.length - 2]!;
    expect(narrowFooter).toContain("read-only");
    expect(narrowFooter).toContain("laptop · online");
    expect(visibleWidth(narrowFooter)).toBeLessThanOrEqual(40);
  });

  it("fits compact footer controls on half-screen 78x36 and 72x24 layouts", () => {
    const state = new AuditState();
    state.applyWsStatus(device());
    state.workspaceRoots = [path.join(os.homedir(), "Projects", "pers", "mcp")];
    state.applyToolStart(start("1", "read", "README.md", 1_000));
    state.applyToolEnd({ callId: "1", status: "ok", durationMs: 2, resultPreview: "ok" });

    const compact =
      "jk nav · ⏎ expand · ^o all · ^g edit · / filter · p pause · x kill · q quit";
    const half = render(state, 78, 36, false);
    expect(half).toHaveLength(36);
    expect(half[33]).toBe("─".repeat(78));
    expect(half[34]!.startsWith(`~${path.sep}Projects${path.sep}pers${path.sep}mcp`)).toBe(true);
    expect(half[34]).toContain("laptop · online");
    expect(half[34]!.trimEnd().endsWith("1/1 · laptop · online")).toBe(true);
    expect(half[35]).toBe(compact);
    expect(half[35]).not.toContain("…");
    for (const line of half) expect(visibleWidth(line)).toBeLessThanOrEqual(78);

    const narrow = render(state, 72, 24, false);
    expect(narrow).toHaveLength(24);
    expect(narrow[21]).toBe("─".repeat(72));
    expect(narrow[22]!.startsWith(`~${path.sep}Projects${path.sep}pers${path.sep}mcp`)).toBe(true);
    expect(narrow[22]).toContain("laptop · online");
    expect(narrow[22]!.trimEnd().endsWith("1/1 · laptop · online")).toBe(true);
    expect(narrow[23]).toBe(
      "jk nav  ⏎ expand  ^o all  ^g edit  / filter  p pause  x kill  q quit"
    );
    expect(narrow[23]).not.toContain("…");
    for (const token of [
      "jk nav",
      "⏎ expand",
      "^o all",
      "^g edit",
      "/ filter",
      "p pause",
      "x kill",
      "q quit",
    ]) {
      expect(narrow[23]).toContain(token);
    }
    for (const line of narrow) expect(visibleWidth(line)).toBeLessThanOrEqual(72);
  });

  it("truncates workspace before device and status in the row-1 footer", () => {
    const state = new AuditState();
    state.applyWsStatus(device());
    state.workspaceRoots = [
      path.join(os.homedir(), "Projects", "pers", "mcp", "deeply", "nested", "workspace", "directory"),
    ];
    const lines = render(state, 40, 12, false);
    expect(lines).toHaveLength(12);
    const statusRow = lines[lines.length - 2]!;
    expect(statusRow.startsWith("~")).toBe(true);
    expect(statusRow).toContain("…");
    expect(statusRow).toContain("laptop · online");
    expect(statusRow.trimEnd().endsWith("0/0 · laptop · online")).toBe(true);
    expect(visibleWidth(statusRow)).toBe(40);
    for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(40);
  });

  it("drops whole low-priority hints on 50x12 and uses a one-row footer on 30x4", () => {
    const state = new AuditState();
    state.applyWsStatus(device());
    state.applyToolStart(start("1", "read", "a.txt", 1_000));
    state.applyToolEnd({ callId: "1", status: "ok", durationMs: 1, resultPreview: "ok" });
    state.applyToolStart(start("2", "grep", "needle", 2_000));
    state.applyToolEnd({ callId: "2", status: "ok", durationMs: 1, resultPreview: "ok" });

    const ultra = render(state, 50, 12, false);
    expect(ultra).toHaveLength(12);
    expect(ultra[9]).toBe("─".repeat(50));
    expect(ultra[10]).toContain("laptop · online");
    expect(ultra[10]!.trimEnd().endsWith("2/2 · laptop · online")).toBe(true);
    expect(ultra[11]).toBe("jk nav · ⏎ expand · ^g edit · / filter · q quit");
    expect(ultra[11]).not.toContain("…");
    for (const line of ultra) expect(visibleWidth(line)).toBeLessThanOrEqual(50);

    const short = render(state, 30, 4, false);
    expect(short).toHaveLength(4);
    expect(short[3]).toContain("laptop · online");
    expect(short[3]!.trimEnd().endsWith("2/2 · laptop · online")).toBe(true);
    expect(short.join("\n")).not.toContain("jk nav");
    for (const line of short) expect(visibleWidth(line)).toBeLessThanOrEqual(30);
  });

  it("uses two footer rows from six rows tall and falls back above that", () => {
    const state = new AuditState();
    state.applyWsStatus(device());

    const row6 = render(state, 80, 6, false);
    expect(row6).toHaveLength(6);
    expect(row6[5]).toContain("jk nav");

    const row5 = render(state, 80, 5, false);
    expect(row5).toHaveLength(5);
    expect(row5[4]).toContain("laptop · online");
    expect(row5[4]).not.toContain("jk nav");
  });

  it("indents empty states, aligns filter prompt with match count, and keeps one footer row while filtering", () => {
    const empty = new AuditState();
    empty.applyWsStatus(device());
    let lines = render(empty, 80, 12, false);
    expect(lines.some((line) => line.startsWith("  Waiting for tool calls..."))).toBe(true);
    empty.setFilter("zzz");
    lines = render(empty, 80, 12, false);
    expect(lines.some((line) => line.startsWith("  (no matching calls)"))).toBe(true);

    const state = new AuditState();
    state.applyWsStatus(device());
    for (let index = 0; index < 3; index++) {
      state.applyToolStart(
        start(String(index + 1), index === 0 ? "read" : "exec", `call-${index}`, 1_000 + index)
      );
      state.applyToolEnd({
        callId: String(index + 1),
        status: "ok",
        durationMs: 1,
        resultPreview: "ok",
      });
    }
    state.enterFilter();
    state.appendFilter("read");

    const filtered = render(state, 80, 12, false);
    expect(filtered).toHaveLength(12);
    expect(filtered[9]).toBe("─".repeat(80));
    expect(
      filtered[10]!.startsWith(`> read${CURSOR_MARKER}${renderFakeCursor(" ")}`)
    ).toBe(true);
    expect(filtered[10]!.trimEnd().endsWith("1/3 matches")).toBe(true);
    expect(filtered[10]).not.toContain("[jk]");
    expect(filtered[11]).toContain("laptop · online");
    expect(filtered[11]!.trimEnd().endsWith("1/3 · laptop · online")).toBe(true);
    for (const line of filtered) expect(visibleWidth(line)).toBeLessThanOrEqual(80);

    const fullscreenFiltering = render(state, 160, 36, false);
    expect(fullscreenFiltering).toHaveLength(36);
    expect(fullscreenFiltering[34]!.startsWith("> read")).toBe(true);
    expect(fullscreenFiltering[34]!.trimEnd().endsWith("1/3 matches")).toBe(true);
    expect(fullscreenFiltering[35]).toContain("laptop · online");
    expect(fullscreenFiltering[35]).not.toContain("[jk] nav");
  });

  it("steps card horizontal padding down from 2 to 1 below width 90", () => {
    const state = new AuditState();
    state.applyToolStart(start("1", "read", "README.md", 1_000));
    state.applyToolEnd({ callId: "1", status: "ok", durationMs: 2, resultPreview: "ok" });

    const wideRow = render(state, 100, 10, false).find((line) => line.includes("✓ read"))!;
    expect(wideRow).toBeDefined();
    expect(wideRow.startsWith("▎  ✓ read")).toBe(true);

    const boundaryRow = render(state, 90, 10, false).find((line) => line.includes("✓ read"))!;
    expect(boundaryRow!.startsWith("▎  ✓ read")).toBe(true);

    const narrowRow = render(state, 89, 10, false).find((line) => line.includes("✓ read"))!;
    expect(narrowRow).toBeDefined();
    expect(narrowRow.startsWith("▎ ✓ read")).toBe(true);
  });

  it("renders the pager footer with a right-pinned line range and wide keybar", () => {
    const state = new AuditState();
    state.applyWsStatus(device());
    state.workspaceRoots = [path.join(os.homedir(), "Projects", "pers", "mcp")];
    const output = Array.from({ length: 40 }, (_, index) => `out ${index}`).join("\n");
    state.applyToolStart(start("1", "exec", "echo many", 1_000, { command: "echo many" }));
    state.applyToolEnd({ callId: "1", status: "ok", durationMs: 6, resultPreview: "ok", output });
    state.togglePager();

    const top = render(state, 160, 36, false);
    expect(top).toHaveLength(36);
    expect(top[33]).toBe("─".repeat(160));
    expect(top[34]!.startsWith(`~${path.sep}Projects${path.sep}pers${path.sep}mcp`)).toBe(true);
    expect(top[34]).toContain("laptop · online");
    expect(top[34]!.trimEnd().endsWith("pager · L10-42/42 · laptop · online")).toBe(true);
    expect(top[35]).toBe("[j/k] scroll  [ctrl+d/u] page  [ctrl+g] edit  [esc/z] back");
    for (const line of top) expect(visibleWidth(line)).toBeLessThanOrEqual(160);

    state.scrollPager(-1_000);
    const upper = render(state, 160, 36, false);
    expect(upper[34]!.trimEnd().endsWith("pager · L1-33/42 · laptop · online")).toBe(true);

    state.scrollPager(1_000);
    const bottom = render(state, 160, 36, false);
    expect(bottom[34]!.trimEnd().endsWith("pager · L10-42/42 · laptop · online")).toBe(true);
  });

  it("keeps output line counts and widths valid across narrow and short sizes", () => {
    const state = new AuditState();
    state.applyWsStatus(device());
    state.workspaceRoots = [path.join(os.homedir(), "Projects", "pers", "mcp", "deep", "path")];
    const output = Array.from({ length: 12 }, (_, index) => `out ${index} ${"x".repeat(20)}`).join(
      "\n"
    );
    state.applyToolStart(start("1", "exec", "echo hello", 1_000, { command: "echo hello" }));
    state.applyToolEnd({
      callId: "1",
      status: "error",
      durationMs: 5,
      resultPreview: "boom",
      output,
    });
    state.applyToolStart(start("2", "read", "README.md", 2_000));
    state.applyToolEnd({ callId: "2", status: "ok", durationMs: 2, resultPreview: "ok" });
    state.toggleExpandAll();

    const widths = [1, 2, 3, 5, 10, 20, 30, 50, 67, 68, 72, 78, 89, 90, 104, 105, 140, 160];
    const heights = [1, 2, 3, 4, 5, 6, 7, 8, 12, 24, 36];
    const assertValid = (): void => {
      for (const width of widths) {
        for (const rows of heights) {
          const lines = render(state, width, rows, false);
          expect(lines).toHaveLength(rows);
          for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
        }
      }
    };

    assertValid();
    state.enterFilter();
    state.appendFilter("read");
    assertValid();
    state.exitFilter(true);
    state.togglePager();
    assertValid();
  });
});

describe("previewTailText", () => {
  it("handles slice boundaries landing on a newline", () => {
    expect(previewTailText("xxxxab\n", 3)).toBe("ab\n");
    expect(previewTailText("xxxx\nabc", 4)).toBe("abc");
    expect(previewTailText("abcd\nrest", 5)).toBe("rest");
  });
});

describe("AuditState spooling and editor snapshots", () => {
  it("spools outputs over 16KB to a 0600 file, keeps a bounded preview, and cleans up", () => {
    const state = new AuditState();
    const fullOutput = Array.from({ length: 2_500 }, (_, index) => `line ${index}`).join("\n");
    state.applyToolStart(start("spool-1", "read", "big.txt", 1_000, { path: "big.txt" }));
    state.applyToolEnd({
      callId: "spool-1",
      status: "ok",
      durationMs: 12,
      resultPreview: "ok",
      output: fullOutput,
    });

    const entry = state.entries[0]!;
    const outputSpool = entry.outputSpool!;
    expect(entry.diffSpool).toBeUndefined();
    expect(outputSpool).toBeDefined();
    expect(outputSpool.lineCount).toBe(2_500);
    expect(fs.readFileSync(outputSpool.path, "utf8")).toBe(fullOutput);
    expect(entry.output!.length).toBeLessThan(fullOutput.length);
    expect(entry.output!.length).toBeLessThanOrEqual(8 * 1024);
    expect(fs.statSync(outputSpool.path).mode & 0o777).toBe(0o600);
    const dir = path.dirname(outputSpool.path);
    expect(path.basename(dir)).toBe(`shellbri-tui-${process.pid}`);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);

    state.toggleExpand();
    const expanded = render(state, 80, 20, false, 1_100).join("\n");
    expect(expanded).toContain("more lines (ctrl+g for $EDITOR)");

    const snapshot = formatCallSnapshot(entry);
    expect(snapshot).toContain("tool: read");
    expect(snapshot).toContain("status: ok");
    expect(snapshot).toContain("timestamp: 1970-01-01T00:00:01.000Z");
    expect(snapshot).toContain("duration: 12ms");
    expect(snapshot).toContain("callId: spool-1");
    expect(snapshot).toContain("line 2499");
    expect(snapshot).toContain('  "path": "big.txt"');

    const snapshotPath = state.writeSnapshotFile(entry.callId, snapshot);
    expect(fs.statSync(snapshotPath).mode & 0o777).toBe(0o600);

    state.cleanupSpool();
    expect(fs.existsSync(outputSpool.path)).toBe(false);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("spools both a large diff and a large output and restores both in the snapshot", () => {
    const state = new AuditState();
    const fullDiff = `--- a.txt\n+++ a.txt\n+${"added\n+".repeat(3_000)}diff-tail`;
    const fullOutput = `output\n${"out line\n".repeat(2_500)}output-tail`;
    state.applyToolStart(start("both-1", "edit", "a.txt", 1_000, { path: "a.txt" }));
    state.applyToolEnd({
      callId: "both-1",
      status: "ok",
      durationMs: 20,
      resultPreview: "ok",
      diff: fullDiff,
      output: fullOutput,
    });

    const entry = state.entries[0]!;
    const diffSpool = entry.diffSpool!;
    const outputSpool = entry.outputSpool!;
    expect(diffSpool).toBeDefined();
    expect(outputSpool).toBeDefined();
    expect(diffSpool.path).not.toBe(outputSpool.path);
    expect(diffSpool.lineCount).toBeGreaterThan(0);
    expect(outputSpool.lineCount).toBeGreaterThan(0);
    expect(entry.diff!.length).toBeLessThan(fullDiff.length);
    expect(entry.output!.length).toBeLessThan(fullOutput.length);
    expect(entry.diff!.length).toBeLessThanOrEqual(8 * 1024);
    expect(entry.output!.length).toBeLessThanOrEqual(8 * 1024);

    // The pager loads the full spooled diff rather than the bounded preview.
    state.togglePager();
    state.scrollPager(100_000);
    const pager = render(state, 100, 30, false, 1_500).join("\n");
    expect(pager).toContain("+diff-tail");
    expect(pager).not.toContain("more lines (ctrl+g for $EDITOR)");
    state.togglePager();

    const snapshot = formatCallSnapshot(entry);
    expect(snapshot).toContain("diff-tail");
    expect(snapshot).toContain("output-tail");
    expect(snapshot).toContain('  "path": "a.txt"');

    const dir = path.dirname(diffSpool.path);
    state.cleanupSpool();
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("keeps tail previews for spooled command output and head previews for other tools", () => {
    const state = new AuditState();
    const middle = Array.from(
      { length: 300 },
      (_, index) => `middle-${index}-${"x".repeat(80)}`
    ).join("\n");
    const fullOutput = `head-marker\n${middle}\ntail-marker\n`;

    state.applyToolStart(start("cmd-spool", "exec", "big", 1_000, { command: "big" }));
    state.applyToolEnd({
      callId: "cmd-spool",
      status: "ok",
      durationMs: 10,
      resultPreview: "ok",
      output: fullOutput,
      exitCode: 0,
      exitLabel: "exit 0",
    });
    const commandEntry = state.entries[0]!;
    expect(commandEntry.outputSpool).toBeDefined();
    expect(commandEntry.outputSpool!.lineCount).toBe(302);
    expect(fs.readFileSync(commandEntry.outputSpool!.path, "utf8")).toBe(fullOutput);
    expect(commandEntry.output).toContain("tail-marker");
    expect(commandEntry.output).not.toContain("head-marker");

    state.applyToolStart(start("read-spool", "read", "big.txt", 2_000, { path: "big.txt" }));
    state.applyToolEnd({
      callId: "read-spool",
      status: "ok",
      durationMs: 10,
      resultPreview: "ok",
      output: fullOutput,
    });
    const readEntry = state.entries[1]!;
    expect(readEntry.outputSpool).toBeDefined();
    expect(readEntry.outputSpool!.lineCount).toBe(302);
    expect(readEntry.output).toContain("head-marker");
    expect(readEntry.output).not.toContain("tail-marker");

    state.cleanupSpool();
  });

  it("resolves the external editor from VISUAL, then EDITOR, then platform default", () => {
    expect(resolveEditorCommand({ VISUAL: "code --wait", EDITOR: "nano" } as NodeJS.ProcessEnv)).toBe(
      "code --wait"
    );
    expect(resolveEditorCommand({ EDITOR: "nano" } as NodeJS.ProcessEnv)).toBe("nano");
    expect(resolveEditorCommand({} as NodeJS.ProcessEnv)).toBe(
      process.platform === "win32" ? "notepad" : "vi"
    );
  });

  it("formats pretty-printed args and reads full diff content from an explicit spool path", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shellbri-snapshot-test-"));
    try {
      const spoolPath = path.join(dir, "call-2.diff");
      const fullDiff = `--- a.ts\n+++ a.ts\n+${"added\n+".repeat(400)}last-diff-line`;
      fs.writeFileSync(spoolPath, fullDiff);
      const snapshot = formatCallSnapshot({
        callId: "2",
        tool: "edit",
        summary: "a.ts",
        args: { path: "a.ts", oldText: "old", newText: "new" },
        startedAt: 2_000,
        status: "ok",
        durationMs: 1_500,
        diff: "--- a.ts",
        diffSpool: { path: spoolPath, lineCount: 403 },
      });
      expect(snapshot).toContain('  "path": "a.ts"');
      expect(snapshot).toContain('  "newText": "new"');
      expect(snapshot).toContain("diff:");
      expect(snapshot).toContain("last-diff-line");
      expect(snapshot).toContain("duration: 1.5s");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("renders multiline exec commands as fenced sh blocks and strips ANSI from output", () => {
    const snapshot = formatCallSnapshot({
      callId: "exec-1",
      tool: "exec",
      summary: "pnpm check",
      args: {
        command: 'export PATH="/nix/bin:$PATH"\npnpm check',
        cwd: "typst-mcp",
        timeoutMs: 120_000,
      },
      startedAt: 3_000,
      status: "ok",
      durationMs: 17_700,
      output: "exit: 0\n\x1b[1m\x1b[32m✓\x1b[39m\x1b[22m test/core.spec.ts \x1b[2m(8 tests)\x1b[22m\r\n",
    });

    expect(snapshot).toContain('command:\n```sh\nexport PATH="/nix/bin:$PATH"\npnpm check\n```');
    expect(snapshot).toContain('  "cwd": "typst-mcp"');
    expect(snapshot).not.toContain("\\npnpm check");
    expect(snapshot).toContain("✓ test/core.spec.ts (8 tests)");
    expect(snapshot).not.toContain("\x1b[");
    expect(snapshot).not.toContain("[32m");
  });
});

describe("mouse accessibility", () => {
  const mouseEvent = (
    overrides: Partial<{
      type: "press" | "release" | "move" | "drag" | "click" | "wheel";
      button: "left" | "middle" | "right" | "none";
      x: number;
      y: number;
      wheelDelta: number;
    }>
  ) => ({
    type: overrides.type ?? "click",
    button: overrides.button ?? "left",
    x: overrides.x ?? 4,
    y: overrides.y ?? 0,
    screenX: overrides.x ?? 4,
    screenY: overrides.y ?? 0,
    width: 80,
    height: 20,
    shift: false,
    alt: false,
    ctrl: false,
    ...(overrides.wheelDelta !== undefined ? { wheelDelta: overrides.wheelDelta } : {}),
  });

  it("selects on first click, expands on second click, and collapses on third click without swallowing press", () => {
    const state = new AuditState();
    state.applyToolStart(start("1", "exec", "echo one", 1_000, { command: "echo one" }));
    state.applyToolEnd({ callId: "1", status: "ok", durationMs: 5, resultPreview: "ok", output: "line a\nline b" });
    state.applyToolStart(start("2", "read", "README.md", 2_000, { path: "README.md" }));
    state.applyToolEnd({ callId: "2", status: "ok", durationMs: 4, resultPreview: "ok", output: "hello" });

    let renders = 0;
    const component = new AuditComponent({
      state,
      rows: () => 20,
      color: () => false,
      onChange: () => {
        renders += 1;
      },
      onTogglePause: () => {},
      onKillCall: () => {},
      onQuit: () => {},
    });

    // Initial render in follow mode selects card 2; card 1 sits at rows 0..2.
    component.render(80);
    expect(state.selected()?.callId).toBe("2");
    expect(state.cardAtRow(1)).toBe("1");

    // Press is left unhandled so click-and-drag still triggers TuiAltScreen text selection.
    expect(component.handleMouse(mouseEvent({ type: "press", y: 1 }))).toBeUndefined();

    // 1st click on unselected card 1 -> selects card 1, still collapsed.
    expect(component.handleMouse(mouseEvent({ type: "click", y: 1 }))).toEqual({ handled: true });
    expect(state.selected()?.callId).toBe("1");
    expect(state.expandedId).toBeNull();
    component.render(80);

    // 2nd click on already-selected card 1 -> expands card 1.
    expect(component.handleMouse(mouseEvent({ type: "click", y: 1 }))).toEqual({ handled: true });
    expect(state.selected()?.callId).toBe("1");
    expect(state.expandedId).toBe("1");
    component.render(80);

    // 3rd click on already-selected expanded card 1 -> collapses card 1.
    expect(component.handleMouse(mouseEvent({ type: "click", y: 1 }))).toEqual({ handled: true });
    expect(state.selected()?.callId).toBe("1");
    expect(state.expandedId).toBeNull();
    expect(renders).toBe(3);
  });

  it("scrolls card selection in stream mode and scrolls lines in pager mode with wheel events", () => {
    const state = new AuditState();
    const bigOutput = Array.from({ length: 40 }, (_, i) => `row ${i}`).join("\n");
    state.applyToolStart(start("1", "read", "a.txt", 1_000, { path: "a.txt" }));
    state.applyToolEnd({ callId: "1", status: "ok", durationMs: 3, resultPreview: "ok", output: bigOutput });
    state.applyToolStart(start("2", "read", "b.txt", 2_000, { path: "b.txt" }));
    state.applyToolEnd({ callId: "2", status: "ok", durationMs: 3, resultPreview: "ok", output: "b" });

    const component = new AuditComponent({
      state,
      rows: () => 15,
      color: () => false,
      onChange: () => {},
      onTogglePause: () => {},
      onKillCall: () => {},
      onQuit: () => {},
    });
    component.render(80);
    expect(state.selected()?.callId).toBe("2");

    // Wheel up selects previous card.
    expect(component.handleMouse(mouseEvent({ type: "wheel", button: "none", wheelDelta: -1 }))).toEqual({
      handled: true,
    });
    expect(state.selected()?.callId).toBe("1");

    // Open pager and wheel down to scroll output lines.
    state.togglePager();
    const before = component.render(80);
    expect(before[before.length - 2]).toContain("pager · L1-");
    expect(component.handleMouse(mouseEvent({ type: "wheel", button: "none", wheelDelta: 3 }))).toEqual({
      handled: true,
    });
    const after = component.render(80);
    expect(after[after.length - 2]).toContain("pager · L4-");
  });
});

describe("plain mode logs", () => {
  it("prints the mode, workspace, audit log, and read-only block reasons", () => {
    const bus = new DaemonEventBus();
    const lines: string[] = [];
    const detach = attachPlainLog(bus, (line) => lines.push(line), {
      readOnly: true,
      workspaceRoots: ["/tmp/work"],
      auditLogPath: "/tmp/audit.jsonl",
    });
    bus.emit("tool:start", {
      callId: "call-1",
      tool: "write",
      summary: "notes.txt",
      args: { path: "notes.txt", content: "nope" },
      startedAt: 1_000,
    });
    bus.emit("tool:end", {
      callId: "call-1",
      status: "blocked",
      durationMs: 2,
      resultPreview: 'Tool "write" is disabled: daemon is running in read-only mode.',
    });
    detach();

    expect(lines.some((line) => line.includes("read-only mode (blocked: exec, write, edit, start_process, send_input, stop_process, start_work, finish_work)"))).toBe(true);
    expect(lines.some((line) => line.includes("workspace /tmp/work"))).toBe(true);
    expect(lines.some((line) => line.includes("audit log /tmp/audit.jsonl"))).toBe(true);
    const blocked = lines.find((line) => line.includes("✗ blocked"))!;
    expect(blocked).toContain("write notes.txt");
    expect(blocked).toContain('Tool "write" is disabled: daemon is running in read-only mode.');
    expect(blocked).toMatch(/^\[\d{2}:\d{2}:\d{2}\] ✗ blocked /);
    expect(blocked).not.toContain("BLOCKED");
    expect(blocked.trimEnd().endsWith("2ms")).toBe(true);
  });

  it("logs read-write mode and includes tool names in normal call logs", () => {
    const bus = new DaemonEventBus();
    const lines: string[] = [];
    const detach = attachPlainLog(bus, (line) => lines.push(line), {
      readOnly: false,
    });
    bus.emit("tool:start", {
      callId: "call-1",
      tool: "read",
      summary: "README.md",
      args: { path: "README.md" },
      startedAt: 1_000,
    });
    bus.emit("tool:end", {
      callId: "call-1",
      status: "ok",
      durationMs: 3,
      resultPreview: "ok",
    });
    bus.emit("daemon:paused", { paused: true });
    bus.emit("daemon:paused", { paused: false });
    detach();

    expect(lines[0]).toContain("read-write mode (all tools enabled)");
    const ok = lines.find((line) => line.includes("✓ ok"))!;
    expect(ok).toContain("read README.md");
    expect(ok).not.toContain(" — ");
    expect(lines.some((line) => line.includes("paused daemon"))).toBe(true);
    expect(lines.some((line) => line.includes("resumed daemon"))).toBe(true);
  });
});
