import path from "node:path";
import { describe, expect, it } from "vitest";
import { runExec, resolveWorkspaceRoots } from "../src/exec.js";
import type { DeviceToolResult } from "@shellbri/protocol";

const WORKSPACE = process.cwd();

function controller(): { signal: AbortSignal; abort: () => void } {
  const ac = new AbortController();
  return { signal: ac.signal, abort: () => ac.abort() };
}

const defaults = { timeoutMs: 5000, signal: controller().signal, getCancelReason: () => undefined };

function joinText(result: DeviceToolResult): string {
  return result.content.map((part: { type: "text"; text: string }) => part.text).join("\n");
}

describe("exec tool", () => {
  it("captures stdout and reports the exit code", async () => {
    const result = await runExec({ command: "printf 'hello exec'" }, { workspaceRoots: [WORKSPACE], ...defaults });
    expect(result.isError).not.toBe(true);
    const text = joinText(result);
    expect(text).toContain("exit: 0");
    expect(text).toContain("hello exec");
  });

  it("flags a non-zero exit code as an error", async () => {
    const result = await runExec({ command: "sh -c 'exit 3'" }, { workspaceRoots: [WORKSPACE], ...defaults });
    expect(result.isError).toBe(true);
    expect(joinText(result)).toContain("exit: 3");
  });

  it("rejects a working directory outside the workspace", async () => {
    const result = await runExec({ command: "pwd", cwd: "/etc" }, { workspaceRoots: [WORKSPACE], ...defaults });
    expect(result.isError).toBe(true);
    expect(joinText(result)).toContain("inside a workspace root");
  });

  it("allows a relative cwd inside the workspace", async () => {
    const result = await runExec({ command: "pwd", cwd: "test" }, { workspaceRoots: [WORKSPACE], ...defaults });
    expect(result.isError).not.toBe(true);
    expect(joinText(result)).toContain(path.join(WORKSPACE, "test"));
  });

  it("kills a command that exceeds the timeout", async () => {
    const result = await runExec({ command: "sleep 5", timeoutMs: 300 }, { workspaceRoots: [WORKSPACE], ...defaults });
    expect(result.isError).toBe(true);
    expect(joinText(result)).toContain("Timed out");
  });

  it("truncates over-budget output with a note", async () => {
    const result = await runExec(
      { command: "node -e \"process.stdout.write('x'.repeat(70000))\"" },
      { workspaceRoots: [WORKSPACE], ...defaults }
    );
    const text = joinText(result);
    expect(text).toContain("[output truncated; full log:");
    expect(text.length).toBeLessThan(70_000);
  });

  it("reports a cancellation reason", async () => {
    const { signal, abort } = controller();
    const timer = setTimeout(() => abort(), 200);
    const result = await runExec({ command: "sleep 5" }, {
      workspaceRoots: [WORKSPACE],
      timeoutMs: 5000,
      signal,
      getCancelReason: () => "cancelled by server",
    });
    clearTimeout(timer);
    expect(result.isError).toBe(true);
    expect(joinText(result)).toContain("cancelled by server");
  });
});

describe("resolveWorkspaceRoots", () => {
  it("rejects a missing workspace directory", () => {
    expect(() => resolveWorkspaceRoots(["/tmp/does-not-exist-shellbri"])).toThrow(
      "Workspace directory does not exist"
    );
  });

  it("returns the realpath and de-duplicates roots", () => {
    const roots = resolveWorkspaceRoots([WORKSPACE, WORKSPACE]);
    expect(roots).toEqual([WORKSPACE]);
  });
});
