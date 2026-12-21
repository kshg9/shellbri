import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  listSessions,
  readProcess,
  sendInput,
  startProcess,
  stopProcess,
} from "../src/process-sessions.js";
import { runExec } from "../src/exec.js";
import type { FsToolContext } from "../src/fs-tools.js";

const tempDirs: string[] = [];
let ctx: FsToolContext;
let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "shellbri-proc-"));
  tempDirs.push(root);
  ctx = { workspaceRoots: [root] };
});

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function text(result: { content: Array<{ text: string }> }): string {
  return result.content.map((part) => part.text).join("\n");
}

function sessionIdOf(result: { content: Array<{ text: string }> }): string {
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
});
