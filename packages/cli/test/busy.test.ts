import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { BusySign, DEFAULT_BUSY_TTL_MS } from "../src/busy.js";
import { DeviceDaemon } from "../src/daemon.js";
import { DaemonEventBus, type ToolEndEvent, type ToolStartEvent } from "../src/events.js";
import type { DeviceConfig } from "../src/config.js";

function resultText(message: Record<string, unknown>): string {
  const result = message.result as { content?: Array<{ type: string; text?: string }> } | undefined;
  return (result?.content ?? []).map((p) => (p.type === "text" ? (p.text ?? "") : "")).join("\n");
}

function isErrorResult(message: Record<string, unknown>): boolean {
  const result = message.result as { isError?: boolean } | undefined;
  return result?.isError === true;
}

class MessageQueue {
  private readonly items: Array<Record<string, unknown>> = [];
  private readonly waiters: Array<(item: Record<string, unknown>) => void> = [];

  push(item: Record<string, unknown>): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter(item);
    else this.items.push(item);
  }

  async next(
    predicate: (item: Record<string, unknown>) => boolean
  ): Promise<Record<string, unknown>> {
    for (;;) {
      const existingIndex = this.items.findIndex(predicate);
      if (existingIndex !== -1) {
        return this.items.splice(existingIndex, 1)[0]!;
      }
      const item = await new Promise<Record<string, unknown>>((resolve) =>
        this.waiters.push(resolve)
      );
      if (predicate(item)) return item;
      this.items.push(item);
    }
  }
}

describe("BusySign", () => {
  it("expires after 10 minutes idle, but never while a matching call is running", () => {
    let now = 1_000_000;
    const busy = new BusySign({ ttlMs: DEFAULT_BUSY_TTL_MS, now: () => now });

    const started = busy.startWork("refactoring parser");
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    // Second start_work fails with note and elapsed time, and never leaks lockId.
    now += 45_000;
    const dup = busy.startWork("other task");
    expect(dup.ok).toBe(false);
    if (!dup.ok) {
      expect(dup.error).toContain("refactoring parser");
      expect(dup.error).toContain("45s");
      expect(dup.error).not.toContain(started.lockId);
    }

    // Wrong lockId is rejected without leaking lockId.
    const badFinish = busy.finishWork("wrong-id");
    expect(badFinish.ok).toBe(false);
    if (!badFinish.ok) {
      expect(badFinish.error).not.toContain(started.lockId);
      expect(badFinish.error).not.toContain("wrong-id");
    }

    // Start a call with the matching lockId and advance 15 minutes while it is still in flight.
    const guard = busy.beginCall(started.lockId);
    expect(guard.matching).toBe(true);
    now += 15 * 60 * 1000;
    expect(busy.getSnapshot()?.note).toBe("refactoring parser");

    // Non-matching call still sees it as busy while in-flight.
    const other = busy.beginCall(undefined);
    expect(other.matching).toBe(false);
    expect(other.busy?.note).toBe("refactoring parser");

    // Releasing resets the idle timer; 9m59s later it is still busy.
    guard.release();
    now += DEFAULT_BUSY_TTL_MS - 1_000;
    expect(busy.getSnapshot()?.note).toBe("refactoring parser");

    // 1s later (10m idle total) it expires.
    now += 1_000;
    expect(busy.getSnapshot()).toBeNull();
    expect(busy.beginCall(undefined).matching).toBe(true);
  });

  it("clears with matching lockId or force: true", () => {
    const busy = new BusySign();
    const first = busy.startWork("task 1");
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(busy.finishWork(first.lockId).ok).toBe(true);
    expect(busy.getSnapshot()).toBeNull();

    const second = busy.startWork("task 2");
    expect(second.ok).toBe(true);
    expect(busy.finishWork(undefined, true).ok).toBe(true);
    expect(busy.getSnapshot()).toBeNull();
  });
});

describe("DeviceDaemon busy sign integration", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function startHarness(busy: BusySign) {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "shellbri-busy-"));
    fs.writeFileSync(path.join(workspace, "hello.txt"), "hello world\n");
    cleanups.push(() => fs.rmSync(workspace, { recursive: true, force: true }));

    const queue = new MessageQueue();
    let serverSocket: WebSocket | null = null;
    const wss = new WebSocketServer({ port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const address = wss.address();
    if (!address || typeof address === "string") throw new Error("Expected numeric port");
    cleanups.push(() => new Promise<void>((resolve) => wss.close(() => resolve())));

    wss.on("connection", (ws) => {
      serverSocket = ws;
      ws.on("message", (raw) => {
        const text = raw.toString();
        if (text === "ping") {
          ws.send("pong");
          return;
        }
        const msg = JSON.parse(text) as Record<string, unknown>;
        queue.push(msg);
        if (msg.type === "hello") {
          ws.send(JSON.stringify({ type: "welcome", serverTime: new Date().toISOString() }));
        }
      });
    });

    const events = new DaemonEventBus();
    const starts: ToolStartEvent[] = [];
    const ends: ToolEndEvent[] = [];
    events.on("tool:start", (e) => starts.push(e));
    events.on("tool:end", (e) => ends.push(e));

    const config: DeviceConfig = {
      origin: `http://127.0.0.1:${address.port}`,
      deviceId: "11111111-1111-4111-8111-111111111111",
      credential: "test-cred",
      name: "test-box",
      platform: "linux-x64",
      protocolVersion: 1,
      createdAt: new Date().toISOString(),
      workspaceRoots: [workspace],
    };

    const daemon = new DeviceDaemon(config, {
      workspaceRoots: [workspace],
      events,
      busy,
      log: () => undefined,
      errorLog: () => undefined,
    });
    const runPromise = daemon.run();
    cleanups.push(async () => {
      daemon.stop();
      await runPromise.catch(() => undefined);
    });

    await queue.next((m) => m.type === "hello");
    if (!serverSocket) throw new Error("Expected server socket");

    let callSeq = 0;
    const callTool = async (tool: string, args: Record<string, unknown>) => {
      const id = `c-${++callSeq}`;
      serverSocket!.send(JSON.stringify({ type: "call", id, tool, args, deadlineMs: 10_000 }));
      return queue.next((m) => m.type === "result" && m.id === id);
    };

    return { workspace, callTool, starts, ends };
  }

  it("keeps the sign alive while the holder only watches a process", async () => {
    let now = 1_000_000;
    const busy = new BusySign({ now: () => now });
    const { callTool } = await startHarness(busy);
    const started = busy.startWork("long build");
    if (!started.ok) throw new Error("expected start");
    const proc = await callTool("start_process", { command: "sleep 30", lockId: started.lockId });
    const sessionId = /session (\S+) /.exec(resultText(proc))![1]!;

    for (let i = 0; i < 3; i++) {
      now += DEFAULT_BUSY_TTL_MS - 1;
      await callTool("read_process", { sessionId, lockId: started.lockId });
    }
    expect(busy.getSnapshot()?.note).toBe("long build");
    await callTool("stop_process", { sessionId, lockId: started.lockId });
  });

  it("refuses writes, warns commands, allows reads, hides lockId from events, and expires cleanly", async () => {
    let now = 5_000_000;
    const busy = new BusySign({ ttlMs: DEFAULT_BUSY_TTL_MS, now: () => now });
    const { workspace, callTool, starts, ends } = await startHarness(busy);

    // Not busy: write succeeds without lockId.
    const freeWrite = await callTool("write", { path: "free.txt", content: "ok\n" });
    expect(isErrorResult(freeWrite)).toBe(false);

    // Start work: returns lockId in reply, never in events.
    const startRes = await callTool("start_work", { note: "editing auth flow" });
    expect(isErrorResult(startRes)).toBe(false);
    const lockMatch = /lockId:\s*([a-f0-9]+)/.exec(resultText(startRes));
    expect(lockMatch).not.toBeNull();
    const lockId = lockMatch![1]!;

    // Write without lockId is refused and marked blocked.
    const blockedWrite = await callTool("write", { path: "blocked.txt", content: "nope\n" });
    expect(isErrorResult(blockedWrite)).toBe(true);
    expect(resultText(blockedWrite)).toContain("editing auth flow");
    expect(resultText(blockedWrite)).not.toContain(lockId);
    expect(fs.existsSync(path.join(workspace, "blocked.txt"))).toBe(false);
    expect(ends[ends.length - 1]?.status).toBe("blocked");

    // Edit without lockId is refused.
    const blockedEdit = await callTool("edit", {
      path: "hello.txt",
      edits: [{ oldText: "hello", newText: "hi" }],
    });
    expect(isErrorResult(blockedEdit)).toBe(true);
    expect(resultText(blockedEdit)).not.toContain(lockId);

    // Write WITH matching lockId succeeds.
    const allowedWrite = await callTool("write", {
      path: "allowed.txt",
      content: "yes\n",
      lockId,
    });
    expect(isErrorResult(allowedWrite)).toBe(false);
    expect(fs.readFileSync(path.join(workspace, "allowed.txt"), "utf8")).toBe("yes\n");

    // Exec without lockId still runs, with warning at top.
    const warnedExec = await callTool("exec", { command: "echo hi" });
    expect(isErrorResult(warnedExec)).toBe(false);
    const warnedText = resultText(warnedExec);
    expect(warnedText.startsWith("Warning: project is busy")).toBe(true);
    expect(warnedText).toContain("editing auth flow");
    expect(warnedText).toContain("hi");
    expect(warnedText).not.toContain(lockId);

    // Exec WITH matching lockId runs without warning.
    const cleanExec = await callTool("exec", { command: "echo clean", lockId });
    expect(isErrorResult(cleanExec)).toBe(false);
    expect(resultText(cleanExec)).not.toContain("Warning: project is busy");
    expect(resultText(cleanExec)).toContain("clean");

    // Reading is never blocked or warned.
    const readRes = await callTool("read", { path: "hello.txt" });
    expect(isErrorResult(readRes)).toBe(false);
    expect(resultText(readRes)).toContain("hello world");
    expect(resultText(readRes)).not.toContain("Warning:");

    // Verify lockId never leaked into any tool:start or tool:end event.
    for (const ev of starts) {
      expect(JSON.stringify(ev)).not.toContain(lockId);
    }
    for (const ev of ends) {
      expect(JSON.stringify(ev)).not.toContain(lockId);
    }

    // Advance 10 minutes idle: busy sign expires and write without lockId succeeds.
    now += DEFAULT_BUSY_TTL_MS;
    const afterExpire = await callTool("write", { path: "after.txt", content: "expired\n" });
    expect(isErrorResult(afterExpire)).toBe(false);
  });
});
