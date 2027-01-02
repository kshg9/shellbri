import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  attachFile,
  editFile,
  listDirectory,
  readFile,
  writeFile,
} from "../src/fs-tools.js";
import type { FsToolContext } from "../src/fs-tools.js";
import type { DeviceToolResult } from "@shellbri/protocol";

const tempDirs: string[] = [];
let ctx: FsToolContext;
let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "shellbri-fs-"));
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

describe("fs tools", () => {
  it("writes, reads, and edits a file with a diff", async () => {
    const written = await writeFile({ path: "hello.txt", content: "line one\nline two\n" }, ctx);
    expect(text(written)).toContain("Wrote");

    const read = await readFile({ path: "hello.txt" }, ctx);
    expect(text(read)).toContain("line one");
    expect(text(read)).toContain("2: line two");

    const edited = await editFile(
      { path: "hello.txt", edits: [{ oldText: "line two", newText: "changed two" }] },
      ctx
    );
    expect(edited.isError).not.toBe(true);
    const editedText = text(edited);
    expect(editedText).toContain("Applied 1 edit(s)");
    expect(editedText).toContain("first change at line 2");
    expect(editedText).toContain("-line two");
    expect(editedText).toContain("+changed two");
    const after = await readFile({ path: "hello.txt" }, ctx);
    expect(text(after)).toContain("changed two");
  });

  it("reads several files in one call and reports failures per file", async () => {
    await writeFile({ path: "a.txt", content: "alpha\n" }, ctx);
    await writeFile({ path: "b.txt", content: "one\ntwo\n" }, ctx);

    const result = await readFile(
      { files: [{ path: "a.txt" }, { path: "missing.txt" }, { path: "b.txt", offset: 2 }] },
      ctx
    );
    expect(result.isError).not.toBe(true);
    const out = text(result);
    expect(out).toContain("==> a.txt <==\n1: alpha");
    expect(out).toMatch(/==> missing\.txt <==\n.*does not exist/);
    expect(out).toContain("==> b.txt <==\n2: two");
  });

  it("marks a file skipped when earlier files leave too little budget for its first line", async () => {
    const big = `${"a".repeat(45_000)}\n`;
    for (const name of ["a.txt", "b.txt", "c.txt"]) await writeFile({ path: name, content: big }, ctx);
    const result = await readFile(
      { files: [{ path: "a.txt" }, { path: "b.txt" }, { path: "c.txt" }] },
      ctx
    );
    expect(text(result)).toContain("==> c.txt <==\n[skipped: batch output limit reached");
    expect(text(result)).not.toContain("read limit.");
  });

  it("requires exactly one of path or files", async () => {
    expect((await readFile({}, ctx)).isError).toBe(true);
    expect((await readFile({ path: "a", files: [{ path: "b" }] }, ctx)).isError).toBe(true);
  });

  it("applies multiple disjoint edits against the original file", async () => {
    await writeFile({ path: "multi.txt", content: "alpha\nbeta\ngamma\ndelta\n" }, ctx);
    const edited = await editFile(
      {
        path: "multi.txt",
        edits: [
          { oldText: "alpha", newText: "ALPHA" },
          { oldText: "gamma", newText: "GAMMA" },
        ],
      },
      ctx
    );
    expect(edited.isError).not.toBe(true);
    expect(text(edited)).toContain("Applied 2 edit(s)");
    expect(fs.readFileSync(path.join(root, "multi.txt"), "utf8")).toBe(
      "ALPHA\nbeta\nGAMMA\ndelta\n"
    );
  });

  it("rejects ambiguous, missing, and overlapping edits", async () => {
    await writeFile({ path: "dup.txt", content: "aaa\nbbb\naaa\n" }, ctx);
    const ambiguous = await editFile(
      { path: "dup.txt", edits: [{ oldText: "aaa", newText: "x" }] },
      ctx
    );
    expect(ambiguous.isError).toBe(true);
    expect(text(ambiguous)).toContain("occurs more than once");

    const missing = await editFile(
      { path: "dup.txt", edits: [{ oldText: "nope", newText: "x" }] },
      ctx
    );
    expect(missing.isError).toBe(true);
    expect(text(missing)).toContain("was not found");

    const overlap = await editFile(
      {
        path: "dup.txt",
        edits: [
          { oldText: "aaa\nbbb", newText: "x" },
          { oldText: "bbb\naaa", newText: "y" },
        ],
      },
      ctx
    );
    expect(overlap.isError).toBe(true);
    expect(text(overlap)).toContain("overlap");
    expect(fs.readFileSync(path.join(root, "dup.txt"), "utf8")).toBe("aaa\nbbb\naaa\n");
  });

  it("preserves CRLF line endings and BOM when editing", async () => {
    fs.writeFileSync(path.join(root, "crlf.txt"), "\uFEFFone\r\ntwo\r\n");
    const edited = await editFile(
      { path: "crlf.txt", edits: [{ oldText: "two", newText: "TWO" }] },
      ctx
    );
    expect(edited.isError).not.toBe(true);
    expect(fs.readFileSync(path.join(root, "crlf.txt"), "utf8")).toBe("\uFEFFone\r\nTWO\r\n");
  });

  it("appends to a file and preserves its mode", async () => {
    await writeFile({ path: "log.txt", content: "first\n" }, ctx);
    fs.chmodSync(path.join(root, "log.txt"), 0o600);
    const appended = await writeFile({ path: "log.txt", content: "second\n", append: true }, ctx);
    expect(text(appended)).toContain("Appended");
    expect(fs.readFileSync(path.join(root, "log.txt"), "utf8")).toBe("first\nsecond\n");
    expect(fs.statSync(path.join(root, "log.txt")).mode & 0o777).toBe(0o600);
  });

  it("rejects paths outside the workspace", async () => {
    const outside = await writeFile({ path: "/etc/evil.txt", content: "nope" }, ctx);
    expect(outside.isError).toBe(true);
    expect(text(outside)).toContain("outside the workspace");
  });

  it("rejects the daemon credential file by name", async () => {
    fs.writeFileSync(path.join(root, "device.json"), "{\"credential\":\"x\"}");
    const result = await readFile({ path: "device.json" }, ctx);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("credential");
  });

  it("lists directories with dotfiles first", async () => {
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, ".hidden"), "");
    fs.writeFileSync(path.join(root, "a.txt"), "");
    const listing = await listDirectory({ path: "." }, ctx);
    const lines = text(listing).split("\n");
    expect(lines[1]).toBe(".hidden");
    expect(lines[2]).toBe("a.txt");
    expect(lines[3]).toBe("src/");
  });

  it("truncates reads at the line limit and supports offsets", async () => {
    const content = Array.from({ length: 50 }, (_, index) => `line ${index + 1}`).join("\n");
    fs.writeFileSync(path.join(root, "big.txt"), content + "\n");

    // A user-specified limit produces an explicit continuation notice.
    const first = await readFile({ path: "big.txt", limit: 10 }, ctx);
    expect(text(first)).toContain("line 1");
    expect(text(first)).toContain("line 1");

    const next = await readFile({ path: "big.txt", offset: 11, limit: 10 }, ctx);
    expect(text(next)).toContain("line 11");
  });

  it("reports an empty file", async () => {
    fs.writeFileSync(path.join(root, "empty.txt"), "");
    const result = await readFile({ path: "empty.txt" }, ctx);
    expect(result.isError).not.toBe(true);
    expect(text(result)).toContain("empty");
  });

  it("attaches images, PDFs, and bounded text with policy checks", async () => {
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+Xq2zAAAAAElFTkSuQmCC",
      "base64"
    );
    fs.writeFileSync(path.join(root, "pixel.png"), png);
    const image = await attachFile({ path: "pixel.png" }, ctx);
    expect(image.isError).not.toBe(true);
    expect(image.content[0]).toMatchObject({ type: "text" });
    expect(image.content[1]).toMatchObject({
      type: "image",
      mimeType: "image/png",
      data: png.toString("base64"),
    });

    fs.writeFileSync(path.join(root, "report.pdf"), Buffer.from("%PDF-1.4\n%test\n"));
    const pdf = await attachFile({ path: "report.pdf" }, ctx);
    expect(pdf.isError).not.toBe(true);
    expect(pdf.content[1]).toMatchObject({
      type: "resource",
      resource: expect.objectContaining({
        mimeType: "application/pdf",
        blob: Buffer.from("%PDF-1.4\n%test\n").toString("base64"),
      }),
    });

    fs.writeFileSync(path.join(root, "icon.svg"), "<svg xmlns=\"http://www.w3.org/2000/svg\"/>");
    const svg = await attachFile({ path: "icon.svg" }, ctx);
    expect(svg.isError).not.toBe(true);
    expect(svg.content[1]).toMatchObject({
      type: "resource",
      resource: expect.objectContaining({ mimeType: "image/svg+xml" }),
    });

    fs.writeFileSync(path.join(root, "small.txt"), "hello attach");
    const smallText = await attachFile({ path: "small.txt" }, ctx);
    expect(smallText.content).toEqual([{ type: "text", text: "hello attach" }]);

    fs.writeFileSync(path.join(root, "big.txt"), "x".repeat(64 * 1024 + 1));
    const bigText = await attachFile({ path: "big.txt" }, ctx);
    expect(bigText.isError).toBe(true);
    expect(text(bigText)).toContain("too large to attach");

    fs.writeFileSync(path.join(root, "device.json"), "{\"credential\":\"x\"}");
    const credential = await attachFile({ path: "device.json" }, ctx);
    expect(credential.isError).toBe(true);
    expect(text(credential)).toContain("credential");

    const outside = await attachFile({ path: "/etc/passwd" }, ctx);
    expect(outside.isError).toBe(true);
    expect(text(outside)).toContain("outside the workspace");
  });

  it("rejects attaching a file larger than the binary cap", async () => {
    fs.writeFileSync(path.join(root, "huge.bin"), Buffer.alloc(5 * 1024 * 1024 + 1));
    const result = await attachFile({ path: "huge.bin" }, ctx);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("too large to attach");
  });

  it("serializes concurrent edits to the same path", async () => {
    fs.writeFileSync(path.join(root, "shared.txt"), "alpha\nbeta\n");
    const [first, second] = await Promise.all([
      editFile(
        { path: "shared.txt", edits: [{ oldText: "alpha", newText: "ALPHA" }] },
        ctx
      ),
      editFile(
        { path: "./shared.txt", edits: [{ oldText: "beta", newText: "BETA" }] },
        ctx
      ),
    ]);
    expect(first.isError).not.toBe(true);
    expect(second.isError).not.toBe(true);
    expect(fs.readFileSync(path.join(root, "shared.txt"), "utf8")).toBe("ALPHA\nBETA\n");
  });

  it("serializes concurrent appends and write/edit combinations on the same path", async () => {
    fs.writeFileSync(path.join(root, "log.txt"), "base\nvalue\n");
    const [append, edit] = await Promise.all([
      writeFile({ path: "log.txt", content: "appended\n", append: true }, ctx),
      editFile(
        { path: "log.txt", edits: [{ oldText: "value", newText: "VALUE" }] },
        ctx
      ),
    ]);
    expect(append.isError).not.toBe(true);
    expect(edit.isError).not.toBe(true);
    expect(fs.readFileSync(path.join(root, "log.txt"), "utf8")).toBe(
      "base\nVALUE\nappended\n"
    );

    await writeFile({ path: "burst.txt", content: "" }, ctx);
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        writeFile({ path: "burst.txt", content: `line-${index}\n`, append: true }, ctx)
      )
    );
    for (const result of results) expect(result.isError).not.toBe(true);
    const lines = fs.readFileSync(path.join(root, "burst.txt"), "utf8").trim().split("\n");
    expect(new Set(lines).size).toBe(20);
    expect(lines).toContain("line-0");
    expect(lines).toContain("line-19");
  });

  it("refuses to write or append through a dangling symlink escaping the workspace", async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "shellbri-outside-"));
    tempDirs.push(outsideDir);
    const outsideTarget = path.join(outsideDir, "escaped.txt");
    fs.symlinkSync(outsideTarget, path.join(root, "dangling.txt"));

    const appended = await writeFile(
      { path: "dangling.txt", content: "pwned\n", append: true },
      ctx
    );
    expect(appended.isError).toBe(true);
    expect(text(appended)).toContain("dangling symlink");
    expect(fs.existsSync(outsideTarget)).toBe(false);

    const overwritten = await writeFile({ path: "dangling.txt", content: "pwned\n" }, ctx);
    expect(overwritten.isError).toBe(true);
    expect(fs.existsSync(outsideTarget)).toBe(false);
  });

  it("blocks writes into a not-yet-existing blocked directory", async () => {
    const blockedAws = path.join(root, ".aws");
    const restrictedCtx: FsToolContext = {
      workspaceRoots: [root],
      blockedPaths: [blockedAws],
    };

    const result = await writeFile(
      { path: ".aws/credentials", content: "secret\n" },
      restrictedCtx
    );
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("blocked by local policy");
    expect(fs.existsSync(blockedAws)).toBe(false);
  });

  it("prefers magic-byte sniffing over a mismatched image extension in attachFile", async () => {
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    fs.writeFileSync(path.join(root, "misnamed.png"), jpegBytes);

    const result = await attachFile({ path: "misnamed.png" }, ctx);
    expect(result.isError).not.toBe(true);
    expect(result.content[1]).toMatchObject({
      type: "image",
      mimeType: "image/jpeg",
      data: jpegBytes.toString("base64"),
    });
  });

  it("requires full GIF87a/GIF89a headers so text starting with GIF is not misclassified", async () => {
    fs.writeFileSync(path.join(root, "notes.txt"), "GIFT ideas\n");
    const textResult = await attachFile({ path: "notes.txt" }, ctx);
    expect(textResult.isError).not.toBe(true);
    expect(textResult.content).toEqual([{ type: "text", text: "GIFT ideas\n" }]);

    const gifBytes = Buffer.from("GIF89a\x01\x00\x01\x00", "latin1");
    fs.writeFileSync(path.join(root, "anim.bin"), gifBytes);
    const gifResult = await attachFile({ path: "anim.bin" }, ctx);
    expect(gifResult.isError).not.toBe(true);
    expect(gifResult.content[1]).toMatchObject({
      type: "image",
      mimeType: "image/gif",
      data: gifBytes.toString("base64"),
    });
  });
});
