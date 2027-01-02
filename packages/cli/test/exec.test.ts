import path from "node:path";
import { describe, expect, it } from "vitest";
import { runExec, resolveWorkspaceRoots } from "../src/exec.js";
import {
  getProcessSession,
  killProcessSession,
  listSessions,
  readProcess,
  waitForSessionExit,
  type ProcessSession,
} from "../src/process-sessions.js";
import type { DeviceToolResult } from "@shellbri/protocol";

const WORKSPACE = process.cwd();

function controller(): { signal: AbortSignal; abort: () => void } {
  const ac = new AbortController();
  return { signal: ac.signal, abort: () => ac.abort() };
}

const defaults = { timeoutMs: 5000, signal: controller().signal, getCancelReason: () => undefined };

function joinText(result: DeviceToolResult): string {
  return result.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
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
    expect(text).toContain("[output truncated;");
    expect(text).toContain("full log:");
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

  it("keeps the exit header first and truncates command output to the tail with a notice", async () => {
    const result = await runExec(
      {
        command:
          "node -e \"for (let i = 0; i < 2100; i++) console.log('line-' + i)\"",
      },
      { workspaceRoots: [WORKSPACE], ...defaults }
    );
    const text = joinText(result);
    const lines = text.split("\n");
    expect(lines[0]).toBe("exit: 0");
    expect(text).toContain("line-2099");
    expect(text).toContain("line-0\n");
    expect(text).toContain("line-399\n");
    expect(text).not.toContain("line-400\n");
    expect(text).toContain("100 lines omitted");
    expect(text).toMatch(
      /\[output truncated; showing first 400 and last 1600 of 2100 lines; sessionId=\S+; full log: .+\]$/
    );

    const sessionId = /sessionId=([A-Za-z0-9-]+)/.exec(text)![1]!;
    const cursor = Number(/cursor=(\d+)/.exec(text)![1]);
    const middle = joinText(await readProcess({ sessionId, cursor }));
    expect(middle).toContain("line-400\n");
    expect(text.indexOf("exit: 0")).toBeLessThan(text.indexOf("line-2099"));
    expect(text.indexOf("line-2099")).toBeLessThan(text.indexOf("[output truncated;"));
  });

  it("returns the true spool tail when output exceeds the 2 MiB in-memory cap", async () => {
    const result = await runExec(
      {
        command:
          "node -e \"process.stdout.write('x'.repeat(2200000) + '\\nFINAL-TAIL-MARKER\\n')\"",
      },
      { workspaceRoots: [WORKSPACE], ...defaults }
    );
    const text = joinText(result);
    expect(result.isError).not.toBe(true);
    expect(text).toContain("FINAL-TAIL-MARKER");
    expect(text).toMatch(
      /\[output truncated; showing first \d+ and last \d+ lines; sessionId=\S+; full log: .+\]$/
    );
    expect(text).not.toMatch(/last \d+ of \d+ lines/);
    expect(text.length).toBeLessThan(70_000);
  });

  it("bounds the spool flush wait for a running noisy process", async () => {
    const yieldTimeMs = 1_200;
    let pinnedSession: ProcessSession | undefined;
    let pinnedAt = 0;
    let floodedChars = 0;
    const started = Date.now();
    const result = await runExec(
      {
        command:
          "node -e \"const c='z'.repeat(65536); for(let i=0;i<40;i++) process.stdout.write(c); const t=setInterval(()=>process.stdout.write(c),10); setTimeout(()=>clearInterval(t),10000);\" # flood-marker",
        yieldTimeMs,
        timeoutMs: 5000,
      },
      {
        workspaceRoots: [WORKSPACE],
        ...defaults,
        onOutput: (chunk) => {
          floodedChars += chunk.length;
          if (pinnedSession !== undefined || floodedChars < 2_200_000) return;
          for (const line of joinText(listSessions()).split("\n")) {
            if (!line.includes("flood-marker")) continue;
            const id = /^([A-Za-z0-9-]+) \[/.exec(line)?.[1];
            const session = id === undefined ? undefined : getProcessSession(id);
            if (session === undefined) continue;
            // Keep one spool write pending to simulate a process that never
            // lets the spool drain while still flooding output.
            session.pendingSpoolWrites++;
            pinnedSession = session;
            pinnedAt = Date.now() - started;
            break;
          }
        },
      }
    );
    const elapsed = Date.now() - started;
    const text = joinText(result);
    expect(text).toContain("Command is still running");
    expect(pinnedSession).toBeDefined();
    expect(pinnedAt).toBeLessThan(yieldTimeMs);
    expect(elapsed).toBeLessThan(yieldTimeMs + 1_000);
    expect(text).toMatch(
      /\[output truncated; showing first \d+ and last \d+ lines; sessionId=\S+; full log: .+\]$/
    );
    expect(text).not.toMatch(/last \d+ of \d+ lines/);

    const sessionId = /sessionId=([A-Za-z0-9-]+)/.exec(text)?.[1];
    const session = sessionId === undefined ? undefined : getProcessSession(sessionId);
    expect(session).toBeDefined();
    expect(session!.truncated).toBe(true);
    expect(session!.spoolFlushWaiters).toHaveLength(0);
    killProcessSession(session!, "SIGKILL");
    await waitForSessionExit(session!, 1000);
  });

  it("streams live output chunks while the command is still running", async () => {
    const chunks: string[] = [];
    let resolveFirst!: () => void;
    const firstSeen = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
    let settled = false;
    const resultPromise = runExec(
      {
        command:
          "node -e \"process.stdout.write('early\\n'); setTimeout(() => process.stdout.write('late\\n'), 250)\"",
        yieldTimeMs: 2000,
        timeoutMs: 5000,
      },
      {
        workspaceRoots: [WORKSPACE],
        timeoutMs: 5000,
        signal: controller().signal,
        getCancelReason: () => undefined,
        onOutput: (chunk) => {
          chunks.push(chunk);
          if (chunk.includes("early")) resolveFirst();
        },
      }
    ).then((result) => {
      settled = true;
      return result;
    });

    await Promise.race([
      firstSeen,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("live output did not arrive early")), 1500)
      ),
    ]);
    expect(settled).toBe(false);
    expect(chunks.join("")).toContain("early");
    expect(chunks.join("")).not.toContain("late");

    const result = await resultPromise;
    expect(result.isError).not.toBe(true);
    expect(chunks.join("")).toContain("late");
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
