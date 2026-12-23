import { describe, expect, it } from "vitest";
import { visibleWidth } from "@earendil-works/pi-tui";
import { AuditComponent, AuditState } from "../src/tui.js";
import type { ToolStartEvent } from "../src/events.js";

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
    expect(state.inspectorOpen).toBe(true);
    state.toggleExpand();
    expect(state.expandedId).toBeNull();
    expect(state.inspectorOpen).toBe(false);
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
    });
    state.applyToolStart(start("2", "read", "/etc/passwd", 2_000, { path: "/etc/passwd" }));
    state.applyToolEnd({
      callId: "2",
      status: "blocked",
      durationMs: 1,
      resultPreview: "Path is blocked by local policy",
    });

    const lines = render(state, 120, 15, false, 2_100);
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

    const footer = lines[lines.length - 1]!;
    expect(footer).toContain("2/2");
    expect(footer).toContain("laptop");
    expect(footer).toContain("online");
    expect(footer).toContain("[↑↓/jk] nav");
    expect(footer).toContain("[enter] expand");
    expect(footer).toContain("[/] filter");
    expect(footer).toContain("[p] pause");
    expect(footer).toContain("[x] kill");
    expect(footer).toContain("[q] quit");

    for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(120);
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
    expect(lines[lines.length - 2]!.trimEnd()).toBe("> ex▌");
    expect(lines[lines.length - 1]).toContain("paused");
    expect(lines[lines.length - 1]).toContain("1/1");
  });
});

describe("AuditState expansion and pager", () => {
  it("expands the selected card inline with full command and up to 30 output lines, then collapses", () => {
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
    // Output is capped to fit the screen (accounting for top/bottom card padding) with a remaining hint.
    expect(expanded.some((line) => line.includes("out 0"))).toBe(true);
    expect(expanded.some((line) => line.includes("out 11"))).toBe(true);
    expect(expanded.some((line) => line.includes("out 12"))).toBe(false);
    expect(expanded.some((line) => line.includes("… 28 more lines"))).toBe(true);
    for (const line of expanded) expect(visibleWidth(line)).toBeLessThanOrEqual(60);

    component.handleInput("\r");
    expect(state.expandedId).toBeNull();
    const collapsed = [...component.render(60)];
    expect(collapsed.some((line) => line.includes("echo 4"))).toBe(false);
    expect(collapsed.some((line) => line.includes("out 0"))).toBe(false);
  });

  it("keeps j/k navigating the call stream even while a card is expanded", () => {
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
    expect(state.expandedId).toBe("1");
    component.handleInput("k");
    expect(state.selected()?.callId).toBe("1");
  });

  it("opens a read-only pager with z, scrolls it without moving selection, and closes with Esc", () => {
    const state = new AuditState();
    const output = Array.from({ length: 40 }, (_, index) => `out ${index}`).join("\n");
    state.applyToolStart(start("1", "exec", "echo many", 1_000, { command: "echo many" }));
    state.applyToolEnd({ callId: "1", status: "ok", durationMs: 6, resultPreview: "ok", output });
    const component = makeComponent(state, 20);

    component.handleInput("z");
    expect(state.pagerOpen).toBe(true);
    const first = [...component.render(80)];
    expect(first[0]).toContain("exec");
    expect(first[1]).toContain("$ echo many");
    expect(first[first.length - 1]).toContain("[esc/z] back");
    expect(first.some((line) => line.includes("out 0"))).toBe(true);
    expect(first.some((line) => line.includes("out 39"))).toBe(false);

    component.handleInput("j");
    expect(state.selected()?.callId).toBe("1");
    const scrolled = [...component.render(80)];
    expect(scrolled).not.toEqual(first);

    state.scrollPager(1_000);
    const bottom = [...component.render(80)];
    expect(bottom.some((line) => line.includes("out 39"))).toBe(true);

    component.handleInput("\x1b");
    expect(state.pagerOpen).toBe(false);
  });
});
