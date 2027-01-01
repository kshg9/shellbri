import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  getMoreResults,
  startFind,
  startGrep,
  stopSearch,
} from "../src/search-sessions.js";
import type { FsToolContext } from "../src/fs-tools.js";
import type { DeviceToolResult } from "@shellbri/protocol";

const tempDirs: string[] = [];
let ctx: FsToolContext;
let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "shellbri-search-"));
  tempDirs.push(root);
  ctx = { workspaceRoots: [root] };
});

afterEach(() => {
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

describe("session-based find", () => {
  it("finds by substring and glob, skipping ignored and hidden dirs", async () => {
    fs.mkdirSync(path.join(root, "src"));
    fs.mkdirSync(path.join(root, "node_modules"));
    fs.mkdirSync(path.join(root, ".git"));
    fs.writeFileSync(path.join(root, "src", "main.ts"), "");
    fs.writeFileSync(path.join(root, "README.md"), "");
    fs.writeFileSync(path.join(root, "node_modules", "x.ts"), "");
    fs.writeFileSync(path.join(root, ".git", "z.ts"), "");
    fs.writeFileSync(path.join(root, ".gitignore"), "ignored.ts\n");
    fs.writeFileSync(path.join(root, "ignored.ts"), "");

    const substring = await startFind({ pattern: "README" }, ctx);
    expect(text(substring)).toContain("README.md");

    const glob = await startFind({ pattern: "**/*.ts" }, ctx);
    const globText = text(glob);
    expect(globText).toContain("src/main.ts");
    expect(globText).not.toContain("node_modules");
    expect(globText).not.toContain(".git/");
    expect(globText).not.toContain("ignored.ts");

    const pathGlob = await startFind({ pattern: "src/**/*.ts" }, ctx);
    expect(text(pathGlob)).toContain("src/main.ts");
  });

  it("pages results through get_more_results and stops sessions", async () => {
    for (let index = 0; index < 105; index++) {
      fs.writeFileSync(path.join(root, `file-${String(index).padStart(3, "0")}.txt`), "");
    }
    const first = await startFind({ pattern: "*.txt" }, ctx);
    const firstText = text(first);
    expect(firstText).toContain("5 more results");
    const sessionId = sessionIdOf(first);

    const second = getMoreResults(sessionId, 10);
    const secondText = text(second);
    expect(secondText).toContain("file-100.txt");
    expect(secondText).not.toContain("more results");

    const expired = getMoreResults(sessionId);
    expect(expired.isError).toBe(true);
    expect(text(expired)).toContain("Unknown or expired search session");
  });

  it("cancels a session with stop_search", async () => {
    for (let index = 0; index < 105; index++) {
      fs.writeFileSync(path.join(root, `f-${index}.txt`), "");
    }
    const first = await startFind({ pattern: "*.txt" }, ctx);
    const sessionId = sessionIdOf(first);
    const stopped = stopSearch(sessionId);
    expect(stopped.isError).not.toBe(true);
    expect(getMoreResults(sessionId).isError).toBe(true);
  });

  it("rejects a search root outside the workspace", async () => {
    const result = await startFind({ pattern: "*.ts", searchRoot: "/etc" }, ctx);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("inside a workspace root");
  });

  it("does not treat dash-prefixed glob patterns as fd options", async () => {
    fs.writeFileSync(path.join(root, "-dash-file.txt"), "ok");
    const result = await startFind({ pattern: "-dash-*.txt" }, ctx);
    expect(result.isError).not.toBe(true);
    expect(text(result)).toContain("-dash-file.txt");

    const injected = await startFind({ pattern: "--exec=echo*" }, ctx);
    expect(injected.isError).not.toBe(true);
    expect(text(injected)).toBe("No matches found");
  });

  it("skips blocked subdirectories nested inside the search root", async () => {
    const blockedDir = path.join(root, ".ssh");
    fs.mkdirSync(blockedDir);
    fs.writeFileSync(path.join(blockedDir, "id_rsa"), "PRIVATE KEY\n");
    fs.writeFileSync(path.join(root, "public.txt"), "ok\n");

    const restrictedCtx: FsToolContext = {
      workspaceRoots: [root],
      blockedPaths: [blockedDir],
    };
    const found = await startFind({ pattern: "*" }, restrictedCtx);
    expect(found.isError).not.toBe(true);
    expect(text(found)).toContain("public.txt");
    expect(text(found)).not.toContain("id_rsa");
  });
});

describe("session-based grep", () => {
  it("finds matches with context, ignoreCase, literal, and glob filter", async () => {
    fs.mkdirSync(path.join(root, "src"));
    fs.mkdirSync(path.join(root, "node_modules"));
    fs.writeFileSync(path.join(root, "src", "a.ts"), "alpha\nBeta marker\ngamma\n");
    fs.writeFileSync(path.join(root, "src", "b.js"), "marker in js\n");
    fs.writeFileSync(path.join(root, "node_modules", "inside.js"), "marker in node_modules\n");

    const basic = await startGrep({ pattern: "marker" }, ctx);
    const basicText = text(basic);
    expect(basicText).toContain("src/a.ts:2: Beta marker");
    expect(basicText).toContain("src/a.ts-1- alpha");
    expect(basicText).toContain("src/a.ts-3- gamma");
    expect(basicText).not.toContain("node_modules");

    const insensitive = await startGrep({ pattern: "beta", ignoreCase: true }, ctx);
    expect(text(insensitive)).toContain("Beta marker");

    const literal = await startGrep({ pattern: "Beta.marker", literal: true }, ctx);
    expect(text(literal)).toContain("No matches found");

    const filtered = await startGrep({ pattern: "marker", glob: "*.js" }, ctx);
    const filteredText = text(filtered);
    expect(filteredText).toContain("src/b.js");
    expect(filteredText).not.toContain("a.ts");
  });

  it("pages grep matches through get_more_results", async () => {
    const lines = Array.from({ length: 105 }, (_, index) => `match line ${index + 1}`).join("\n");
    fs.writeFileSync(path.join(root, "many.txt"), lines + "\n");

    const first = await startGrep({ pattern: "match line" }, ctx);
    const firstText = text(first);
    expect(firstText).toContain("5 more results");
    const sessionId = sessionIdOf(first);

    const second = getMoreResults(sessionId, 10);
    expect(text(second)).toContain("match line 101");
    expect(text(second)).not.toContain("more results");
  });

  it("skips blocked subdirectories nested inside the grep root", async () => {
    const blockedDir = path.join(root, ".ssh");
    fs.mkdirSync(blockedDir);
    fs.writeFileSync(path.join(blockedDir, "id_rsa"), "SECRET_TOKEN_123\n");
    fs.writeFileSync(path.join(root, "visible.txt"), "SECRET_TOKEN_123\n");

    const restrictedCtx: FsToolContext = {
      workspaceRoots: [root],
      blockedPaths: [blockedDir],
    };
    const result = await startGrep({ pattern: "SECRET_TOKEN_123", glob: "*" }, restrictedCtx);
    expect(result.isError).not.toBe(true);
    expect(text(result)).toContain("visible.txt");
    expect(text(result)).not.toContain("id_rsa");
  });
});
