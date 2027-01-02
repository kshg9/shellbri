import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ProcessSessionLimitError,
  getProcessSession,
  killAllProcessSessions,
  killProcessSession,
  listSessions,
  readProcess,
  readSessionTail,
  removeProcessSession,
  sendInput,
  startProcess,
  setShellWrapper,
  startProcessSession,
  stopProcess,
  subscribeProcessOutput,
  waitForSessionExit,
} from "../src/process-sessions.js";
import { runExec } from "../src/exec.js";
import type { FsToolContext } from "../src/fs-tools.js";
import type { DeviceToolResult } from "@shellbri/protocol";

const tempDirs: string[] = [];
let ctx: FsToolContext;
let root: string;

function clearSessions(): void {
  killAllProcessSessions();
  for (const line of text(listSessions()).split("\n")) {
    const match = /^([A-Za-z0-9-]+) \[/.exec(line);
    if (!match) continue;
    const session = getProcessSession(match[1]!);
    if (session?.running) killProcessSession(session, "SIGKILL");
    removeProcessSession(match[1]!);
  }
}

beforeEach(() => {
  clearSessions();
  root = fs.mkdtempSync(path.join(os.tmpdir(), "shellbri-proc-"));
  tempDirs.push(root);
  ctx = { workspaceRoots: [root] };
});

afterEach(() => {
  clearSessions();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function text(result: DeviceToolResult): string {
  return result.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
}

function sessionIdOf(result: DeviceToolResult): string {
  const match = /sessionId=([A-Za-z0-9-]+)/.exec(text(result));
  if (!match) throw new Error(`No sessionId in: ${text(result)}`);
  return match[1]!;
}

describe("process sessions", () => {
  it("starts a process, reads output, and reports exit", async () => {
    const started = await startProcess(
      { command: "printf 'one\\ntwo\\n'; sleep 0.2; printf 'three\\n'" },
      ctx
    );
    expect(started.isError).not.toBe(true);
    const sessionId = sessionIdOf(started);

    const first = await readProcess({ sessionId, waitMs: 500 });
    const firstText = text(first);
    expect(firstText).toContain("one");
    expect(firstText).toContain("two");
    const cursorMatch = /cursor=(\d+)/.exec(firstText);
    expect(cursorMatch).not.toBeNull();
    const cursor = Number(cursorMatch![1]);

    const second = await readProcess({ sessionId, cursor, waitMs: 500 });
    const secondText = text(second);
    expect(secondText).toContain("three");
    const secondCursor = Number(/cursor=(\d+)/.exec(secondText)![1]);

    const third = await readProcess({ sessionId, cursor: secondCursor, waitMs: 500 });
    expect(text(third)).toContain("exited");
  });

  it("writes stdin and stops a running process", async () => {
    const started = await startProcess({ command: "cat" }, ctx);
    const sessionId = sessionIdOf(started);

    const sent = sendInput({ sessionId, input: "hello stdin" });
    expect(sent.isError).not.toBe(true);

    const read = await readProcess({ sessionId, waitMs: 500 });
    expect(text(read)).toContain("hello stdin");

    const stopped = await stopProcess({ sessionId });
    expect(text(stopped)).toContain("exited");
    const after = await readProcess({ sessionId });
    expect(text(after)).toContain("exited");
  });

  it("lists sessions and rejects unknown ids", async () => {
    const started = await startProcess({ command: "sleep 5" }, ctx);
    const sessionId = sessionIdOf(started);
    const list = listSessions();
    expect(text(list)).toContain(sessionId);
    await stopProcess({ sessionId });

    const unknown = await readProcess({ sessionId: "does-not-exist" });
    expect(unknown.isError).toBe(true);
    expect(text(unknown)).toContain("Unknown or expired process session");
  });

  it("returns a sessionId from exec when the command outlives yieldTimeMs", async () => {
    const controller = new AbortController();
    const result = await runExec(
      { command: "printf 'started\\n'; sleep 5", yieldTimeMs: 200, timeoutMs: 10_000 },
      {
        workspaceRoots: [root],
        timeoutMs: 10_000,
        signal: controller.signal,
        getCancelReason: () => undefined,
      }
    );
    expect(result.isError).not.toBe(true);
    const sessionId = sessionIdOf(result);
    expect(text(result)).toContain("started");

    const read = await readProcess({ sessionId });
    expect(text(read)).toContain("started");
    const stopped = await stopProcess({ sessionId });
    expect(text(stopped)).toContain("exited");
  });

  it("reads the true spool tail for a truncated running session", async () => {
    const session = startProcessSession(
      "node -e \"process.stdout.write('x'.repeat(2200000) + '\\nLIVE-TAIL-MARKER\\n'); setTimeout(() => {}, 3000)\"",
      root
    );
    let resolveMarker!: () => void;
    const markerSeen = new Promise<void>((resolve) => {
      resolveMarker = resolve;
    });
    const unsubscribe = subscribeProcessOutput(session, (chunk) => {
      if (chunk.includes("LIVE-TAIL-MARKER")) resolveMarker();
    });
    await Promise.race([
      markerSeen,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("marker output was not observed")), 5000)
      ),
    ]);
    unsubscribe();

    const tail = await readSessionTail(session, 100 * 1024);
    expect(session.truncated).toBe(true);
    expect(session.output.length).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(session.output).not.toContain("LIVE-TAIL-MARKER");
    expect(tail).toContain("LIVE-TAIL-MARKER");

    killProcessSession(session, "SIGKILL");
    await waitForSessionExit(session, 1000);
  });

  it("delivers live output chunks to subscribers until they unsubscribe", async () => {
    const session = startProcessSession("sleep 0.1; printf 'late\\n'", root);
    const chunks: string[] = [];
    let resolveLate!: () => void;
    const lateSeen = new Promise<void>((resolve) => {
      resolveLate = resolve;
    });
    const unsubscribe = subscribeProcessOutput(session, (chunk) => {
      chunks.push(chunk);
      if (chunk.includes("late")) resolveLate();
    });
    await Promise.race([
      lateSeen,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("live output listener was not called")), 2000)
      ),
    ]);
    unsubscribe();
    expect(chunks.join("")).toContain("late");
    await waitForSessionExit(session, 1000);
    expect(session.running).toBe(false);
  });

  it("does not spawn a process when startProcess receives an aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await startProcess({ command: "sleep 5" }, ctx, controller.signal);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Cancelled: request cancelled.");
    expect(text(result)).toContain("cancelled before the process started");
    expect(text(listSessions())).toBe("No process sessions.");
  });

  it("caps at 32 sessions, evicts the oldest finished one first, and errors when all 32 are running", async () => {
    const runningIds: string[] = [];
    for (let index = 0; index < 31; index++) {
      runningIds.push(startProcessSession("sleep 30", root).id);
    }
    const finished = startProcessSession("true", root);
    await waitForSessionExit(finished, 2000);
    expect(finished.running).toBe(false);

    const replacement = startProcessSession("true", root);
    expect(getProcessSession(finished.id)).toBeUndefined();
    expect(getProcessSession(replacement.id)).toBeDefined();
    for (const id of runningIds) expect(getProcessSession(id)).toBeDefined();

    // Fill every slot with a live process; a 33rd start is rejected clearly.
    clearSessions();
    const allRunning: string[] = [];
    for (let index = 0; index < 32; index++) {
      allRunning.push(startProcessSession("sleep 30", root).id);
    }
    expect(getProcessSession(allRunning[31]!)).toBeDefined();
    expect(() => startProcessSession("true", root)).toThrow(ProcessSessionLimitError);

    const result = await startProcess({ command: "sleep 5" }, ctx);
    expect(result.isError).toBe(true);
    const body = text(result);
    expect(body).toContain("All 32 process sessions are still running.");
    expect(body).toContain("Use list_sessions to find one to stop, then retry.");
  });

  it("rejects exec when all 32 process sessions are running", async () => {
    for (let index = 0; index < 32; index++) startProcessSession("sleep 30", root);
    const result = await runExec(
      { command: "printf nope", timeoutMs: 5000 },
      {
        workspaceRoots: [root],
        timeoutMs: 5000,
        signal: new AbortController().signal,
        getCancelReason: () => undefined,
      }
    );
    expect(result.isError).toBe(true);
    const body = text(result);
    expect(body).toContain("All 32 process sessions are still running.");
    expect(body).toContain("Use list_sessions to find one to stop, then retry.");
  });

  it("blocks sendInput when stdin matches blockedCommands", async () => {
    const started = await startProcess({ command: "cat" }, ctx);
    const sessionId = sessionIdOf(started);

    const blocked = sendInput(
      { sessionId, input: "reboot" },
      { blockedCommands: ["\\b(shutdown|reboot|halt|poweroff)\\b"] }
    );
    expect(blocked.isError).toBe(true);
    expect(text(blocked)).toContain("Blocked by local policy");

    await stopProcess({ sessionId });
  });

  it("does not crash when sending input to a process that closed stdin", async () => {
    const started = await startProcess({ command: "exec <&-; sleep 5" }, ctx);
    const sessionId = sessionIdOf(started);

    // Give the shell a moment to close stdin before writing.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(() => sendInput({ sessionId, input: "hello" })).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 100));

    await stopProcess({ sessionId });
  });

  it("keeps streaming new output via readProcess after exceeding 2 MB", async () => {
    const started = await startProcess(
      {
        command:
          "node -e \"process.stdout.write('a'.repeat(2200000) + '\\nAFTER-2MB-MARKER\\n');\"",
      },
      ctx
    );
    const sessionId = sessionIdOf(started);
    const session = getProcessSession(sessionId)!;
    await waitForSessionExit(session, 5000);
    expect(session.truncated).toBe(true);

    // Jump straight to the 2 MB mark and read the overflow tail.
    let lastText = text(await readProcess({ sessionId, cursor: 2 * 1024 * 1024 }));
    let combined = lastText;
    let cursorMatch = /cursor=(\d+)/.exec(lastText);
    while (lastText.includes("more output available") && cursorMatch) {
      lastText = text(await readProcess({ sessionId, cursor: Number(cursorMatch[1]) }));
      combined += "\n" + lastText;
      cursorMatch = /cursor=(\d+)/.exec(lastText);
    }
    expect(combined).toContain("AFTER-2MB-MARKER");
  });
});

describe("shell wrapper", () => {
  const run = async (command: string, cwd: string): Promise<string> => {
    const session = startProcessSession(command, cwd);
    await waitForSessionExit(session, 5_000);
    return session.output;
  };

  afterEach(() => setShellWrapper([]));

  it("prefixes commands with the configured wrapper", async () => {
    setShellWrapper(["env", "SHELLBRI_WRAPPED=yes"]);
    expect(await run('printf "%s" "$SHELLBRI_WRAPPED"', process.cwd())).toBe("yes");
  });

  it("skips nix develop when no flake.nix is above the working directory", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shellbri-noflake-"));
    setShellWrapper(["nix", "develop", "-c"]);
    expect(await run("printf plain", dir)).toBe("plain");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
