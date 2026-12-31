import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildPolicy, checkCommand, describePolicy } from "../src/policy.js";
import { attachFile, readFile, writeFile } from "../src/fs-tools.js";
import { runExec } from "../src/exec.js";
import { startProcess } from "../src/process-sessions.js";
import type { FsToolContext } from "../src/fs-tools.js";
import type { DeviceToolResult } from "@shellbri/protocol";

const tempDirs: string[] = [];
let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "shellbri-policy-"));
  tempDirs.push(root);
});

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function text(result: DeviceToolResult): string {
  return result.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
}

describe("local policy", () => {
  it("blocks catastrophic commands by default and allows normal ones", () => {
    const policy = buildPolicy([root]);
    expect(checkCommand(policy.blockedCommands, "rm -rf /")).not.toBeNull();
    expect(checkCommand(policy.blockedCommands, "rm -rf /*")).not.toBeNull();
    expect(checkCommand(policy.blockedCommands, "shutdown -h now")).not.toBeNull();
    expect(checkCommand(policy.blockedCommands, "mkfs.ext4 /dev/sda1")).not.toBeNull();
    expect(checkCommand(policy.blockedCommands, "rm -rf ./build")).toBeNull();
    expect(checkCommand(policy.blockedCommands, "echo hello")).toBeNull();
  });

  it("includes readOnly in the get_config policy description", () => {
    expect(buildPolicy([root]).readOnly).toBe(false);
    const policy = buildPolicy([root], { readOnly: true });
    expect(policy.readOnly).toBe(true);
    expect(JSON.parse(describePolicy(policy))).toMatchObject({ readOnly: true });
  });

  it("blocks file access to policy-protected directories", async () => {
    const secretDir = path.join(root, "secret");
    fs.mkdirSync(secretDir);
    fs.writeFileSync(path.join(secretDir, "token.txt"), "shh");
    const ctx: FsToolContext = {
      workspaceRoots: [root],
      blockedPaths: [fs.realpathSync(secretDir)],
    };

    const read = await readFile({ path: "secret/token.txt" }, ctx);
    expect(read.isError).toBe(true);
    expect(text(read)).toContain("blocked by local policy");

    const attach = await attachFile({ path: "secret/token.txt" }, ctx);
    expect(attach.isError).toBe(true);
    expect(text(attach)).toContain("blocked by local policy");

    const write = await writeFile({ path: "secret/new.txt", content: "x" }, ctx);
    expect(write.isError).toBe(true);
    expect(text(write)).toContain("blocked by local policy");
  });

  it("refuses blocked commands in exec and start_process", async () => {
    const controller = new AbortController();
    const execResult = await runExec(
      { command: "rm -rf /" },
      {
        workspaceRoots: [root],
        timeoutMs: 5000,
        signal: controller.signal,
        getCancelReason: () => undefined,
        blockedCommands: buildPolicy([root]).blockedCommands,
      }
    );
    expect(execResult.isError).toBe(true);
    expect(text(execResult)).toContain("Blocked by local policy");

    const startResult = await startProcess(
      { command: "shutdown -h now" },
      { workspaceRoots: [root], blockedCommands: buildPolicy([root]).blockedCommands }
    );
    expect(startResult.isError).toBe(true);
    expect(text(startResult)).toContain("Blocked by local policy");
  });
});
